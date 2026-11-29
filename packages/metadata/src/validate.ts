import { FIELD_TYPES, type FieldType } from './field-types.ts';
import type { ChangesetPlan, FieldSpec } from './dsl.ts';
import type { EntitySnap, MetaSnapshot } from './snapshot.ts';

/** Column names every ext table already has. */
export const RESERVED_FIELDS = new Set([
  'id',
  'company_id',
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
  'archived_at',
]);
/** SQL words we refuse as keys even though identifiers are quoted, to keep reports sane. */
const SQL_WORDS = new Set([
  'select',
  'from',
  'where',
  'table',
  'user',
  'order',
  'group',
  'by',
  'and',
  'or',
  'not',
  'null',
  'true',
  'false',
  'join',
  'limit',
  'offset',
  'union',
  'insert',
  'update',
  'delete',
  'grant',
  'create',
  'drop',
  'alter',
  'default',
  'primary',
  'references',
  'check',
  'column',
  'as',
  'case',
]);

export interface ValidationIssue {
  op: number;
  message: string;
}

const MAX_FORM_DEPTH = 4;

/**
 * Deterministic semantic validation of a plan against current metadata (spec 5.6 step 3).
 * Simulates operations in order, so a plan may add an entity and then fields on it.
 */
export function validatePlan(plan: ChangesetPlan, snap: MetaSnapshot): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const entities = new Map<string, EntitySnap>(
    [...snap.entities].map(([k, v]) => [k, { ...v, fields: new Set(v.fields) }]),
  );
  // form key -> { entity, depth }, starting from the real depths of existing forms.
  const forms = new Map(snap.forms);
  const parents = new Map(snap.parents);
  const fresh = new Set<string>(); // entities created in this plan
  const add = (op: number, message: string): void => {
    issues.push({ op, message });
  };

  const checkField = (i: number, ent: EntitySnap, f: FieldSpec, isNewEntity: boolean): void => {
    if (RESERVED_FIELDS.has(f.key) || SQL_WORDS.has(f.key) || f.key.endsWith('_id')) {
      add(i, `field key "${f.key}" is reserved`);
    }
    if (ent.fields.has(f.key)) add(i, `field "${f.key}" already exists on "${ent.key}"`);
    const spec = FIELD_TYPES[f.type as FieldType];
    for (const opt of Object.keys(f.options)) {
      if (!(spec.options as readonly string[]).includes(opt)) {
        add(i, `option "${opt}" is not valid for type ${f.type}`);
      }
    }
    if (
      f.options.min !== undefined &&
      f.options.max !== undefined &&
      f.options.min > f.options.max
    ) {
      add(i, `min is greater than max on "${f.key}"`);
    }
    if (['status', 'dropdown', 'multi_dropdown'].includes(f.type) && !f.options.choices?.length) {
      add(i, `type ${f.type} needs choices`);
    }
    if (f.type === 'link') {
      const target = f.options.entity;
      const t = target ? entities.get(target) : undefined;
      if (!t) add(i, `link target entity "${target ?? ''}" does not exist`);
      else if (t.storage !== 'ext')
        add(i, 'links to system entities arrive with module extensions');
    }
    if (f.type === 'formula')
      add(i, 'formula fields arrive with the expression engine (Phase 1 later)');
    if (f.required && !isNewEntity && f.type !== 'checkbox') {
      add(
        i,
        `"${f.key}" cannot be required on an existing table yet: add it as optional, fill it in, then make it required`,
      );
    }
    const keys = f.options.choices?.map((c) => c.key) ?? [];
    if (new Set(keys).size !== keys.length) add(i, `duplicate choice keys on "${f.key}"`);
    ent.fields.add(f.key);
  };

  const newEntity = (i: number, key: string, fields: FieldSpec[]): EntitySnap | undefined => {
    if (entities.has(key)) {
      add(i, `entity "${key}" already exists`);
      return undefined;
    }
    if (SQL_WORDS.has(key)) add(i, `entity key "${key}" is reserved`);
    const snapE: EntitySnap = {
      key,
      table: `t_${key}`,
      storage: 'ext',
      isSystem: false,
      fields: new Set(),
    };
    entities.set(key, snapE);
    fresh.add(key);
    for (const f of fields) checkField(i, snapE, f, true);
    return snapE;
  };

  plan.operations.forEach((op, i) => {
    switch (op.op) {
      case 'add_entity':
        newEntity(i, op.entity, op.fields);
        break;
      case 'add_child_entity': {
        const parent = entities.get(op.parent);
        if (!parent) add(i, `parent entity "${op.parent}" does not exist`);
        else if (parent.storage !== 'ext')
          add(i, 'child entities of system entities arrive with module extensions');
        if (newEntity(i, op.entity, op.fields)) parents.set(op.entity, op.parent);
        break;
      }
      case 'add_field': {
        const ent = entities.get(op.entity);
        if (!ent) add(i, `entity "${op.entity}" does not exist`);
        else if (ent.storage !== 'ext')
          add(i, `custom fields on system entity "${op.entity}" arrive with module extensions`);
        else checkField(i, ent, op.field, fresh.has(op.entity));
        break;
      }
      case 'add_form': {
        if (forms.has(op.form)) add(i, `form "${op.form}" already exists`);
        if (!entities.has(op.entity)) add(i, `entity "${op.entity}" does not exist`);
        let depth = 1;
        if (op.parentForm) {
          const parentForm = forms.get(op.parentForm);
          if (!parentForm) add(i, `parent form "${op.parentForm}" does not exist`);
          else {
            depth = parentForm.depth + 1;
            if (parents.get(op.entity) !== parentForm.entity) {
              add(
                i,
                `"${op.entity}" is not a child of "${parentForm.entity}", so it cannot be a sub-screen of "${op.parentForm}"`,
              );
            }
          }
          if (depth > MAX_FORM_DEPTH) add(i, `form tree deeper than ${MAX_FORM_DEPTH} levels`);
        }
        forms.set(op.form, { entity: op.entity, depth });
        break;
      }
      case 'rename_label': {
        const ent = entities.get(op.entity);
        if (!ent) add(i, `entity "${op.entity}" does not exist`);
        else if (op.field && !ent.fields.has(op.field))
          add(i, `field "${op.field}" does not exist`);
        break;
      }
    }
  });
  return issues;
}
