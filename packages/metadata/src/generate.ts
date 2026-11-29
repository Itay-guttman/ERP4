import { DEFAULT_PRIORITY_CHOICES, FIELD_TYPES, type FieldType } from './field-types.ts';
import { IDENT, type ChangesetPlan, type FieldSpec } from './dsl.ts';

/** Quotes an identifier that already matched IDENT (defence in depth). */
export function qi(name: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
}
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const tableOf = (entity: string): string => `ext.${qi(`t_${entity}`)}`;

export interface GeneratedChangeset {
  up: string[];
  down: string[];
}

function columnDef(f: FieldSpec, isNewEntity: boolean): string | null {
  const spec = FIELD_TYPES[f.type as FieldType];
  if (!spec.sql) return null;
  const col = qi(f.key);
  const parts = [col, spec.sql];
  const choiceList =
    f.options.choices ?? (f.type === 'priority' ? DEFAULT_PRIORITY_CHOICES : undefined);
  const choices = choiceList?.map((c) => lit(c.key)).join(', ');
  if (f.type === 'checkbox') parts.push('not null default false');
  else if (f.required && isNewEntity) parts.push('not null');
  if (f.type === 'person') parts.push('references core.app_user (id)');
  if (choices && (f.type === 'status' || f.type === 'priority' || f.type === 'dropdown')) {
    parts.push(`check (${col} in (${choices}))`);
  }
  if (choices && f.type === 'multi_dropdown')
    parts.push(`check (${col} <@ array[${choices}]::text[])`);
  if (f.type === 'rating') parts.push(`check (${col} between 1 and 5)`);
  if (f.type === 'integer' && f.options.min !== undefined) {
    parts.push(`check (${col} >= ${Math.trunc(f.options.min)})`);
  }
  if (f.type === 'integer' && f.options.max !== undefined) {
    parts.push(`check (${col} <= ${Math.trunc(f.options.max)})`);
  }
  if (f.type === 'short_text' && f.options.maxLength) {
    parts.push(`check (char_length(${col}) <= ${Math.trunc(f.options.maxLength)})`);
  }
  return parts.join(' ');
}

/** Links (and parent keys) are same-company: FKs bypass RLS, so the FK itself must carry company_id. */
function linkFk(column: string, target: string): string {
  return `foreign key (${qi(column)}, company_id) references ${tableOf(target)} (id, company_id)`;
}

function createTable(entity: string, fields: FieldSpec[], parent?: string): string[] {
  const t = tableOf(entity);
  const cols = [
    'id uuid primary key default gen_random_uuid()',
    'company_id uuid not null references core.company (id)',
    ...(parent ? [`${qi(`${parent}_id`)} uuid not null`] : []),
    'created_at timestamptz not null default now()',
    'created_by uuid',
    'updated_at timestamptz',
    'updated_by uuid',
    'archived_at timestamptz',
    ...fields.map((f) => columnDef(f, true)).filter((c): c is string => c !== null),
    'unique (id, company_id)',
    ...(parent ? [linkFk(`${parent}_id`, parent)] : []),
    ...fields
      .filter((f) => f.type === 'link' && f.options.entity)
      .map((f) => linkFk(f.key, f.options.entity ?? '')),
  ];
  return [
    `create table ${t} (\n  ${cols.join(',\n  ')}\n)`,
    `create index on ${t} (company_id)`,
    ...(parent ? [`create index on ${t} (${qi(`${parent}_id`)})`] : []),
    `alter table ${t} enable row level security`,
    // Forced: the owning studio role is subject to RLS too (ADR-0006).
    `alter table ${t} force row level security`,
    `create policy company_isolation on ${t} using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))`,
    `grant select, insert, update on ${t} to erp4_app`,
  ];
}

/**
 * Deterministic DDL from a validated plan (spec 5.6 step 4). The LLM never writes SQL.
 * Down statements archive instead of dropping: tables and columns are renamed with the version,
 * and archived tables lose their runtime grants.
 */
export function generateDdl(plan: ChangesetPlan, version: number): GeneratedChangeset {
  const up: string[] = [];
  const down: string[] = [];
  const created = new Set<string>();
  for (const op of plan.operations) {
    switch (op.op) {
      case 'add_entity':
      case 'add_child_entity': {
        if (!IDENT.test(op.entity)) throw new Error(`bad key ${op.entity}`);
        up.push(
          ...createTable(
            op.entity,
            op.fields,
            op.op === 'add_child_entity' ? op.parent : undefined,
          ),
        );
        down.unshift(
          `revoke all on ${tableOf(op.entity)} from erp4_app`,
          `alter table ${tableOf(op.entity)} rename to ${qi(`t_${op.entity}__archived_v${version}`)}`,
        );
        created.add(op.entity);
        break;
      }
      case 'add_field': {
        const t = tableOf(op.entity);
        const def = columnDef(op.field, created.has(op.entity));
        if (!def) break;
        up.push(`alter table ${t} add column ${def}`);
        const isLink = op.field.type === 'link' && op.field.options.entity;
        if (isLink) {
          up.push(
            `alter table ${t} add constraint ${qi(`${op.field.key}_link`)} ${linkFk(op.field.key, op.field.options.entity ?? '')}`,
          );
        }
        if (!created.has(op.entity)) {
          down.unshift(
            ...(isLink ? [`alter table ${t} drop constraint ${qi(`${op.field.key}_link`)}`] : []),
            `alter table ${t} rename column ${qi(op.field.key)} to ${qi(`${op.field.key}__archived_v${version}`)}`,
          );
        }
        break;
      }
      case 'add_form':
      case 'rename_label':
        break; // metadata only
    }
  }
  return { up, down };
}
