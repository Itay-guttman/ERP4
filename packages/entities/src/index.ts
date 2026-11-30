import type { PoolClient } from 'pg';
import { z } from 'zod';

export { L, bool, date, email, longtext, money, num, phone, ref, status, text } from './defs.ts';

/**
 * Schema-driven entities for module foundations (CRM, HR, projects, assets...). A module
 * describes its tables once; the server derives validated create/update/list commands (on the
 * command bus, so audited and idempotent) and the screens render from the same description.
 * Tables and their RLS come from normal migrations; column names equal field keys.
 */

export type Localized = { he: string; en: string };

export type FieldType =
  'text' | 'longtext' | 'number' | 'money' | 'date' | 'bool' | 'status' | 'email' | 'phone' | 'ref';

export interface FieldDef {
  key: string;
  type: FieldType;
  label: Localized;
  required?: boolean;
  /** For 'status': allowed values with labels; the first is the default. */
  options?: { value: string; label: Localized }[];
  /** For 'ref': the referenced entity (e.g. 'hr.employee' or a core table like 'ar.customer'). */
  ref?: string;
  /** Shown in lists (default true). */
  list?: boolean;
  /** Personal data (e.g. national ID): never returned by list queries, so not by API or MCP lists. */
  sensitive?: boolean;
  /** Set only by the module's own commands (a status, a total): shown, never edited by hand. */
  readonly?: boolean;
}

export interface EntityDef {
  /** Catalog name, also the table: `crm.lead`. */
  name: string;
  module: string;
  label: Localized;
  plural: Localized;
  fields: FieldDef[];
  /** Field shown when another entity references this one. */
  display: string;
  orderBy?: string;
  /** Companies may add their own columns (default true). */
  customizable?: boolean;
  /** Records are archived and restored (`archived_at`), never deleted; lists hide archived ones. */
  archivable?: boolean;
  /** Written only by the module's commands: no generic create or update (a log, an archive). */
  readonly?: boolean;
  /** Buttons on the selected record (Submit, Approve, Post): each runs a catalog command. */
  recordActions?: RecordAction[];
  /** Optional fields the screen shows until the company picks its own with "+". */
  defaultFields?: string[];
}

/** A button on a selected record: runs `command` with the record's fields mapped by `from`. */
export interface RecordAction {
  key: string;
  label: Localized;
  command: string;
  /** Command input key -> record field (usually { id: 'id' }). */
  from: Record<string, string>;
  /** The command input that takes a date the person picks (defaults to today). */
  date?: string;
  /** The command input that takes an exchange rate (asked when the record is in a foreign currency). */
  rate?: string;
  /** Shown only while the record's field holds one of these values. */
  when?: { field: string; in: string[] };
  fixed?: Record<string, unknown>;
}

/** A column a company added to an entity (ui.custom_field); values live in the row's `custom`. */
export interface CustomFieldDef {
  key: string;
  type:
    | 'text'
    | 'longtext'
    | 'number'
    | 'money'
    | 'date'
    | 'checkbox'
    | 'status'
    | 'email'
    | 'phone'
    | 'url'
    | 'people'
    | 'rating';
  label: Localized;
  options?: { value: string; label: Localized; color?: string }[];
}

export class CustomValueError extends Error {}

function customSchema(f: CustomFieldDef): z.ZodType {
  switch (f.type) {
    case 'text':
      return z.string().max(500);
    case 'longtext':
      return z.string().max(20000);
    case 'number':
    case 'money':
      return z
        .union([
          decimal,
          z
            .number()
            .finite()
            .transform((n) => String(n)),
        ])
        .pipe(decimal);
    case 'date':
      return z.iso.date();
    case 'checkbox':
      return z.boolean();
    case 'status': {
      const values = (f.options ?? []).map((o) => o.value);
      return z.string().refine((v) => values.includes(v), 'not one of the column options');
    }
    case 'email':
      return z.email();
    case 'phone':
      return z.string().regex(/^[0-9+\-() ]{5,30}$/);
    case 'url':
      return z.url({ protocol: /^https?$/ }).max(1000);
    case 'rating':
      return z.number().int().min(0).max(5);
    case 'people':
      return z.uuid();
  }
}

/** People columns hold employees of the same company, nobody else. */
export async function checkPeople(
  c: PoolClient,
  companyId: string,
  values: Record<string, unknown> | undefined,
  defs: CustomFieldDef[],
): Promise<void> {
  if (!values) return;
  const ids = [
    ...new Set(
      defs
        .filter((d) => d.type === 'people')
        .map((d) => values[d.key])
        .filter((v): v is string => typeof v === 'string'),
    ),
  ];
  if (!ids.length) return;
  const r = await c.query<{ n: number }>(
    'select count(*)::int as n from hr.employee where company_id = $1 and id = any ($2::uuid[])',
    [companyId, ids],
  );
  if ((r.rows[0]?.n ?? 0) !== ids.length)
    throw new CustomValueError('a People column holds an employee of this company');
}

/** Checks custom values against the company's column definitions; null clears a value. */
export function checkCustom(
  values: Record<string, unknown> | undefined,
  defs: CustomFieldDef[],
): Record<string, unknown> | undefined {
  if (!values) return undefined;
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    const d = byKey.get(k);
    if (!d) throw new CustomValueError(`unknown column ${k}`);
    if (v === null || v === '') {
      out[k] = null;
      continue;
    }
    const r = customSchema(d).safeParse(v);
    if (!r.success)
      throw new CustomValueError(`${d.label.en}: ${r.error.issues[0]?.message ?? 'invalid'}`);
    out[k] = r.data;
  }
  return out;
}

const customInput = z.record(z.string().regex(/^c_[a-z0-9_]{1,40}$/), z.unknown()).optional();

/** A domain action a module page offers as a form; it runs a catalog command. */
export interface ActionDef {
  command: string;
  label: Localized;
  fields: FieldDef[];
}

export interface ModuleDef {
  key: string;
  label: Localized;
  summary: Localized;
  entities: EntityDef[];
  actions?: ActionDef[];
}

const KEY = /^[a-z][a-z0-9_]{0,62}$/;
const TABLE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** Fails fast on a malformed definition (keys end up in SQL as identifiers). */
export function checkEntity(e: EntityDef): void {
  if (!TABLE.test(e.name)) throw new Error(`bad entity name ${e.name}`);
  const keys = new Set<string>();
  for (const f of e.fields) {
    if (!KEY.test(f.key) || ['id', 'company_id', 'created_at', 'created_by'].includes(f.key))
      throw new Error(`bad field key ${e.name}.${f.key}`);
    if (keys.has(f.key)) throw new Error(`duplicate field ${e.name}.${f.key}`);
    keys.add(f.key);
    if (f.type === 'status' && !f.options?.length)
      throw new Error(`${e.name}.${f.key} needs options`);
    if (f.type === 'ref' && !(f.ref && TABLE.test(f.ref)))
      throw new Error(`${e.name}.${f.key} needs ref`);
  }
  if (!keys.has(e.display)) throw new Error(`${e.name}: display field ${e.display} missing`);
}

const decimal = z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/, 'a decimal number');

function fieldSchema(f: FieldDef): z.ZodType {
  switch (f.type) {
    case 'text':
      return z.string().max(500);
    case 'longtext':
      return z.string().max(20000);
    case 'number':
    case 'money':
      return decimal;
    case 'date':
      return z.iso.date();
    case 'bool':
      return z.boolean();
    case 'status':
      return z.enum((f.options ?? []).map((o) => o.value) as [string, ...string[]]);
    case 'email':
      return z.email();
    case 'phone':
      return z.string().regex(/^[0-9+\-() ]{5,30}$/);
    case 'ref':
      return z.uuid();
  }
}

/** A required text field (a title, a name) cannot be blank. */
function requiredText(f: FieldDef, s: z.ZodType): z.ZodType {
  return f.required && (f.type === 'text' || f.type === 'longtext')
    ? s.refine((v) => typeof v === 'string' && v.trim() !== '', 'cannot be empty')
    : s;
}

/** Create input: required fields must be present; optional ones may be null or absent. */
export function createSchema(e: EntityDef) {
  const shape: Record<string, z.ZodType> = { companyId: z.uuid() };
  for (const f of e.fields) {
    if (f.readonly) continue;
    const s = requiredText(f, fieldSchema(f));
    shape[f.key] = f.required ? s : s.nullable().optional();
  }
  if (e.customizable !== false) shape['custom'] = customInput;
  return z.object(shape).strict() as z.ZodObject<Record<string, z.ZodType>> &
    z.ZodType<{ companyId: string }>;
}

/** Update input: id plus any subset of fields. */
export function updateSchema(e: EntityDef) {
  const shape: Record<string, z.ZodType> = { companyId: z.uuid(), id: z.uuid() };
  for (const f of e.fields) {
    if (f.readonly) continue;
    const s = requiredText(f, fieldSchema(f));
    shape[f.key] = (f.required ? s : s.nullable()).optional();
  }
  if (e.customizable !== false) shape['custom'] = customInput;
  return z.object(shape).strict() as z.ZodObject<Record<string, z.ZodType>> &
    z.ZodType<{ companyId: string }>;
}

const quote = (ident: string) =>
  ident
    .split('.')
    .map((p) => `"${p}"`)
    .join('.');

export async function createRow(
  c: PoolClient,
  e: EntityDef,
  x: Record<string, unknown> & { companyId: string },
  by: string,
  defs: CustomFieldDef[] = [],
): Promise<{ id: string }> {
  const fields = e.fields.filter((f) => x[f.key] !== undefined);
  const cols = ['company_id', 'created_by', ...fields.map((f) => f.key)];
  const vals: unknown[] = [x.companyId, by, ...fields.map((f) => x[f.key])];
  const custom = checkCustom(x['custom'] as Record<string, unknown> | undefined, defs);
  if (custom && e.customizable !== false) {
    cols.push('custom');
    vals.push(JSON.stringify(custom));
  }
  for (const f of e.fields)
    if (f.type === 'status' && x[f.key] === undefined) {
      cols.push(f.key);
      vals.push(f.options?.[0]?.value);
    }
  const r = await c.query<{ id: string }>(
    `insert into ${quote(e.name)} (${cols.map((k) => `"${k}"`).join(', ')}) values (${cols
      .map((_, i) => `$${i + 1}`)
      .join(', ')}) returning id`,
    vals,
  );
  return { id: r.rows[0]?.id as string };
}

export async function updateRow(
  c: PoolClient,
  e: EntityDef,
  x: Record<string, unknown> & { companyId: string; id?: unknown },
  defs: CustomFieldDef[] = [],
): Promise<{ id: string }> {
  const fields = e.fields.filter((f) => x[f.key] !== undefined);
  const custom = checkCustom(x['custom'] as Record<string, unknown> | undefined, defs);
  const sets = fields.map((f, i) => `"${f.key}" = $${i + 3}`);
  const vals: unknown[] = [x.id, x.companyId, ...fields.map((f) => x[f.key])];
  if (custom && Object.keys(custom).length && e.customizable !== false) {
    vals.push(JSON.stringify(custom));
    sets.push(`custom = custom || $${vals.length}::jsonb`);
  }
  if (!sets.length) return { id: String(x.id) };
  const r = await c.query<{ id: string }>(
    `update ${quote(e.name)} set ${sets.join(', ')} where id = $1 and company_id = $2${e.archivable ? ' and archived_at is null' : ''} returning id`,
    vals,
  );
  if (!r.rows[0]) throw new EntityNotFound(`${e.label.en} not found (or archived)`);
  return { id: r.rows[0].id };
}

export async function listRows(
  c: PoolClient,
  e: EntityDef,
  companyId: string,
  /** Child screens: rows whose reference field points at the selected parent. */
  parent?: { field: string; id: string },
  /** Search over every column of the row. */
  q?: string,
  /** Reports and dashboards read every row (up to 50,000), screens the latest 1,000. */
  max = 1000,
  /** Drill-down: exactly these records, whatever their age. */
  ids?: string[],
): Promise<unknown[]> {
  const cols = ['id', ...e.fields.filter((f) => !f.sensitive).map((f) => f.key), 'created_at'];
  if (e.customizable !== false) cols.push('custom');
  const ref = parent ? e.fields.find((f) => f.key === parent.field && f.type === 'ref') : undefined;
  if (parent && !ref) throw new EntityNotFound(`${e.name} has no reference ${parent.field}`);
  const dates = new Set(e.fields.filter((f) => f.type === 'date').map((f) => f.key));
  const select = `${cols
    .map((k) => (dates.has(k) ? `to_char("${k}", 'YYYY-MM-DD') as "${k}"` : `"${k}"`))
    .join(', ')}, (select string_agg(k.source || ': ' || k.source_key, ', ' order by k.source)
       from mig.source_key k where k.company_id = t.company_id and k.erp4_id = t.id::text) as legacy_id`;
  const order = e.orderBy && KEY.test(e.orderBy) ? `"${e.orderBy}"` : 'created_at desc';
  return (
    await c.query(
      `select ${select} from ${quote(e.name)} t where company_id = $1${ref ? ` and "${ref.key}" = $2` : ''}${q ? ` and t::text ilike $${ref ? 3 : 2}` : ''}${ids ? ` and id = any ($${2 + (ref ? 1 : 0) + (q ? 1 : 0)}::uuid[])` : ''}${e.archivable && !ids ? ' and archived_at is null' : ''} order by ${order} limit ${Math.min(Math.max(1, Math.trunc(max)), 50_000)}`,
      [
        companyId,
        ...(ref && parent ? [parent.id] : []),
        ...(q ? [`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`] : []),
        ...(ids ? [ids] : []),
      ],
    )
  ).rows;
}

/** How many rows a child screen has under one parent (the count on its tab). */
export async function countRows(
  c: PoolClient,
  e: EntityDef,
  companyId: string,
  parent: { field: string; id: string },
): Promise<number> {
  const ref = e.fields.find((f) => f.key === parent.field && f.type === 'ref');
  if (!ref) throw new EntityNotFound(`${e.name} has no reference ${parent.field}`);
  const r = await c.query<{ n: string }>(
    `select count(*)::text as n from ${quote(e.name)} where company_id = $1 and "${ref.key}" = $2${e.archivable ? ' and archived_at is null' : ''}`,
    [companyId, parent.id],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export class EntityNotFound extends Error {}
