import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { CommandBus } from '@erp4/kernel';
import { DEFAULT_PRIORITY_CHOICES, type FieldType } from './field-types.ts';
import { qi } from './generate.ts';

/** Runtime view of one live ext entity, read from metadata. */
export interface EntityDef {
  key: string;
  table: string;
  fields: Array<{
    key: string;
    type: FieldType;
    required: boolean;
    isSystem: boolean;
    choices: string[];
  }>;
  parentKey: string | null;
}

export class UnknownEntityError extends Error {}
export class BadRequestError extends Error {}

export async function loadEntityDef(c: PoolClient, key: string): Promise<EntityDef> {
  const e = await c.query<{ id: string; table_name: string; storage: string }>(
    'select id, table_name, storage from meta.entity where key = $1 and archived_at is null',
    [key],
  );
  const ent = e.rows[0];
  if (!ent || ent.storage !== 'ext') throw new UnknownEntityError(key);
  const f = await c.query<{
    key: string;
    type: FieldType;
    required: boolean;
    is_system: boolean;
    options: { choices?: { key: string }[] };
  }>(
    `select key, type, required, is_system, options from meta.field
     where entity_id = $1 and archived_at is null and type <> 'formula' order by position`,
    [ent.id],
  );
  const p = await c.query<{ parent: string }>(
    `select pe.key as parent from meta.relation r join meta.entity pe on pe.id = r.parent_entity_id
     where r.child_entity_id = $1 and r.archived_at is null`,
    [ent.id],
  );
  return {
    key,
    table: ent.table_name,
    parentKey: p.rows[0]?.parent ?? null,
    fields: f.rows.map((r) => ({
      key: r.key,
      type: r.type,
      required: r.required,
      isSystem: r.is_system,
      choices:
        r.options.choices?.map((ch) => ch.key) ??
        (r.type === 'priority' ? DEFAULT_PRIORITY_CHOICES.map((ch) => ch.key) : []),
    })),
  };
}

const DECIMAL = /^-?\d{1,14}(\.\d{1,6})?$/;

function zodFor(f: EntityDef['fields'][number]): z.ZodType {
  const enumOf = (choices: string[]): z.ZodType =>
    choices.length ? z.enum(choices as [string, ...string[]]) : z.string();
  switch (f.type) {
    case 'short_text':
    case 'long_text':
    case 'phone':
      return z.string().max(100000);
    case 'email':
      return z.email();
    case 'url':
      return z.url();
    case 'integer':
    case 'auto_number':
      return z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
    case 'decimal':
    case 'money':
    case 'percent':
      return z.string().regex(DECIMAL, 'decimal string, up to 6 places');
    case 'status':
    case 'priority':
    case 'dropdown':
      return enumOf(f.choices);
    case 'multi_dropdown':
      return z.array(enumOf(f.choices));
    case 'checkbox':
      return z.boolean();
    case 'date':
      return z.iso.date();
    case 'datetime':
      return z.iso.datetime({ offset: true });
    case 'person':
    case 'link':
    case 'file':
      return z.uuid();
    case 'rating':
      return z.number().int().min(1).max(5);
    case 'tags':
      return z.array(z.string().max(60)).max(50);
    case 'location':
      return z.record(z.string(), z.unknown());
    case 'formula':
      return z.never();
  }
}

/** Zod schema for a row's values; unknown keys (including system columns) are rejected. */
export function valuesSchema(
  def: EntityDef,
  mode: 'create' | 'update',
): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  for (const f of def.fields) {
    if (f.isSystem && mode === 'update') continue; // the parent link never moves
    if (f.type === 'auto_number') continue; // assigned by the system, never by clients
    const base = zodFor(f);
    shape[f.key] =
      mode === 'create' && f.required && f.type !== 'checkbox' ? base : base.nullable().optional();
  }
  return z.object(shape).strict() as unknown as z.ZodType<Record<string, unknown>>;
}

const columns = (def: EntityDef): string =>
  [
    ...['id', 'company_id', 'created_at', 'updated_at'].map(qi),
    // A date is a day, not a moment: read it as YYYY-MM-DD (no time zone shift).
    ...def.fields.map((f) =>
      f.type === 'date' ? `to_char(${qi(f.key)}, 'YYYY-MM-DD') as ${qi(f.key)}` : qi(f.key),
    ),
  ].join(', ');

export async function listRows(
  c: PoolClient,
  def: EntityDef,
  opts: { parentId?: string | undefined; limit: number; offset: number },
): Promise<Record<string, unknown>[]> {
  const params: unknown[] = [];
  let where = 'archived_at is null';
  if (opts.parentId) {
    if (!def.parentKey) throw new BadRequestError(`${def.key} has no parent`);
    params.push(opts.parentId);
    where += ` and ${qi(`${def.parentKey}_id`)} = $${params.length}`;
  }
  params.push(Math.min(Math.max(opts.limit, 1), 500), Math.max(opts.offset, 0));
  const r = await c.query(
    `select ${columns(def)} from ext.${qi(def.table)} where ${where}
     order by created_at, id limit $${params.length - 1} offset $${params.length}`,
    params,
  );
  return r.rows as Record<string, unknown>[];
}

/** Registers generic data commands on the bus; every write is audited with before/after. */
export function registerDataCommands(bus: CommandBus): void {
  bus.register({
    name: 'data.create',
    input: z.object({
      entity: z.string(),
      companyId: z.uuid(),
      values: z.record(z.string(), z.unknown()),
    }),
    authorize: async (ctx, input) =>
      ctx.companyIds.map((x) => x.toLowerCase()).includes(input.companyId.toLowerCase()),
    handle: async (c, input, ctx) => {
      const def = await loadEntityDef(c, input.entity);
      const values = valuesSchema(def, 'create').parse(input.values);
      const keys = Object.keys(values);
      const cols = ['company_id', 'created_by', ...keys].map(qi).join(', ');
      const ph = ['$1', '$2', ...keys.map((_, i) => `$${i + 3}`)].join(', ');
      const r = await c.query(
        `insert into ext.${qi(def.table)} (${cols}) values (${ph}) returning ${columns(def)}`,
        [
          input.companyId,
          ctx.principal.onBehalfOf ?? ctx.principal.id,
          ...keys.map((k) => values[k]),
        ],
      );
      const row = r.rows[0] as Record<string, unknown>;
      return {
        result: row,
        audit: {
          companyId: input.companyId,
          entity: `ext.${def.key}`,
          recordId: String(row['id']),
          after: values,
        },
      };
    },
  });
  bus.register({
    name: 'data.update',
    input: z.object({
      entity: z.string(),
      id: z.uuid(),
      values: z.record(z.string(), z.unknown()),
    }),
    // Row visibility under RLS is the company check; field-level permissions come later.
    authorize: async () => true,
    handle: async (c, input, ctx) => {
      const def = await loadEntityDef(c, input.entity);
      const values = valuesSchema(def, 'update').parse(input.values);
      const keys = Object.keys(values);
      const before = await c.query(
        `select ${columns(def)} from ext.${qi(def.table)} where id = $1 for update`,
        [input.id],
      );
      const old = before.rows[0] as Record<string, unknown> | undefined;
      if (!old) throw new UnknownEntityError(`${def.key}/${input.id}`);
      if (!keys.length) return { result: old };
      const sets = keys.map((k, i) => `${qi(k)} = $${i + 2}`).join(', ');
      const r = await c.query(
        `update ext.${qi(def.table)} set ${sets}, updated_at = now(), updated_by = $${keys.length + 2}
         where id = $1 returning ${columns(def)}`,
        [input.id, ...keys.map((k) => values[k]), ctx.principal.onBehalfOf ?? ctx.principal.id],
      );
      const row = r.rows[0] as Record<string, unknown>;
      return {
        result: row,
        audit: {
          companyId: String(row['company_id']),
          entity: `ext.${def.key}`,
          recordId: input.id,
          before: Object.fromEntries(keys.map((k) => [k, old[k]])),
          after: values,
        },
      };
    },
  });
}
