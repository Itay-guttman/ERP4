import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withSession } from '@erp4/kernel';
import { planOpeningBalances } from '@erp4/ledger';
import { inCompany, omitKey, runCommand, type Actor, type Deps } from './api-surface.ts';

/**
 * Migration engine (spec: fast migration from Priority, NetSuite, CRMs and spreadsheets).
 * Source-independent: rows arrive as plain objects (from a file, or a connector such as Priority),
 * are mapped onto any catalog command's input, validated in a dry run, then written through the
 * normal command path (validated, audited, idempotent). Each row's key comes from its source id,
 * so re-running a migration never duplicates data.
 */

/** Header synonyms (English, Hebrew, Priority form columns) for each common input field. */
export const SYNONYMS: Record<string, string[]> = {
  code: [
    'code',
    'id',
    'number',
    'קוד',
    'מספר',
    'מס',
    'custname',
    'supname',
    'customer number',
    'vendor number',
    'account number',
    'מספר לקוח',
    'מספר ספק',
    'entityid',
    'customer id',
    'vendor id',
  ],
  nameHe: [
    'name',
    'שם',
    'name he',
    'שם בעברית',
    'custdes',
    'supdes',
    'partdes',
    'תאור',
    'תיאור',
    'description',
    'warhsdes',
    'company name',
    'companyname',
    'display name',
  ],
  nameEn: ['name en', 'english name', 'שם באנגלית', 'ecustdes', 'esupdes', 'epartdes'],
  sku: [
    'sku',
    'item',
    'part',
    'מקט',
    'מק"ט',
    'partname',
    'catalog number',
    'קוד פריט',
    'itemid',
    'item name/number',
    'name/number',
  ],
  vatId: [
    'vat',
    'vat id',
    'vatnum',
    'tax id',
    'vatregnumber',
    'tax reg. number',
    'tax number',
    'עוסק',
    'עוסק מורשה',
    'חפ',
    'ח.פ',
    'מספר עוסק',
    'wtaxnum',
  ],
  currency: ['currency', 'מטבע', 'code currency', 'curr'],
  email: ['email', 'e-mail', 'mail', 'אימייל', 'דואל', 'דוא"ל'],
  phone: ['phone', 'tel', 'telephone', 'טלפון', 'נייד', 'mobile', 'phonenum'],
  uom: ['uom', 'unit', 'יחידה', 'יחידת מידה', 'unitname'],
  termsDays: ['terms', 'payment terms', 'תנאי תשלום', 'שוטף', 'paydes'],
  name: ['name', 'שם', 'full name', 'שם מלא', 'contact', 'איש קשר'],
  full_name: ['full name', 'name', 'שם מלא', 'שם', 'employee'],
  company_name: ['company', 'account', 'חברה', 'שם חברה', 'organization'],
  title: ['title', 'כותרת', 'opportunity', 'deal', 'עסקה', 'opportunity name'],
  amount: ['amount', 'value', 'סכום', 'שווי', 'deal value'],
  warehouseCode: ['warehouse', 'מחסן', 'warhsname'],
  qty: ['qty', 'quantity', 'כמות', 'balance', 'יתרה', 'tbalance'],
  unitCost: ['cost', 'unit cost', 'עלות', 'price', 'מחיר'],
  accountCode: ['account', 'account code', 'חשבון', 'מספר חשבון', 'accname'],
  debit: ['debit', 'חובה', 'dr'],
  credit: ['credit', 'זכות', 'cr'],
  customerId: ['customer', 'לקוח', 'custname', 'customer code', 'קוד לקוח'],
  vendorId: ['vendor', 'supplier', 'ספק', 'supname', 'vendor code', 'קוד ספק'],
  itemId: ['item', 'sku', 'partname', 'מקט', 'מק"ט', 'פריט'],
  warehouseId: ['warehouse', 'מחסן', 'warhsname'],
  sourceDocNo: ['document', 'doc no', 'invoice', 'מספר מסמך', 'מספר חשבונית', 'ivnum'],
  vendorInvoiceNo: ['vendor invoice', 'invoice no', 'מספר חשבונית ספק', 'bookno'],
  issueDate: ['date', 'invoice date', 'תאריך', 'תאריך חשבונית', 'ivdate'],
  billDate: ['date', 'bill date', 'תאריך', 'ivdate'],
  dueDate: ['due date', 'due', 'תאריך פירעון', 'payday'],
  rate: ['rate', 'exchange rate', 'שער'],
  vatAmount: ['vat', 'vat amount', 'מעמ', 'מע"מ'],
};

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/["'״׳]/g, '')
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Suggests source column → input field, by exact name first, then synonyms. */
export function suggestMapping(headers: string[], fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<string>();
  for (const f of fields) {
    const want = [f, ...(SYNONYMS[f] ?? [])].map(norm);
    const hit =
      headers.find((h) => !used.has(h) && norm(h) === norm(f)) ??
      headers.find((h) => !used.has(h) && want.includes(norm(h)));
    if (hit) {
      out[f] = hit;
      used.add(hit);
    }
  }
  // Second pass: a column whose name contains a known word ("שם לקוח" → name, "Customer VAT
  // number" → VAT), longest words first, so report exports with longer titles still match.
  // Every (field, column) pair scores by its longest matching word; the best pairs are taken
  // first, so "Customer name" goes to the name, not to whichever field happens to come first.
  const pairs: { f: string; h: string; len: number; share: number }[] = [];
  for (const f of fields) {
    if (out[f]) continue;
    const words = [f, ...(SYNONYMS[f] ?? [])].map(norm).filter((w) => w.length >= 2);
    for (const h of headers) {
      if (used.has(h)) continue;
      const tokens = ` ${norm(h)} `;
      const len = Math.max(
        0,
        ...words.filter((w) => tokens.includes(` ${w} `)).map((w) => w.length),
      );
      if (len) pairs.push({ f, h, len, share: len / Math.max(1, norm(h).length) });
    }
  }
  pairs.sort((a, b) => b.len - a.len || b.share - a.share);
  for (const p of pairs) {
    if (out[p.f] || used.has(p.h)) continue;
    out[p.f] = p.h;
    used.add(p.h);
  }
  // One name column serves both languages when the export has only one.
  if (fields.includes('nameEn') && !out['nameEn'] && out['nameHe']) out['nameEn'] = out['nameHe'];
  if (fields.includes('nameHe') && !out['nameHe'] && out['nameEn']) out['nameHe'] = out['nameEn'];
  return out;
}

type JsonSchema = {
  properties?: Record<string, { type?: string | string[] }>;
  required?: string[];
};

/** Builds a command input from one source row and a mapping (field → source column). */
const INVISIBLE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Input fields that hold amounts or quantities (normalized: thousands separators, (negative)). */
const NUMERIC = new Set([
  'amount',
  'qty',
  'unitCost',
  'debit',
  'credit',
  'balance',
  'vatAmount',
  'functionalAmount',
  'foreignAmount',
  'rate',
  'cost',
  'salvage',
  'budget',
  'hours',
  'estimate_hours',
  'capacity_hours',
  'quantity',
  'unitPrice',
  'netAmount',
  'useful_life_months',
]);

/** "1,234.56", "1.234,56", "1 234,56", "(12.5)" → canonical decimal; returns null if not a number. */
export function normalizeNumber(raw: string): string | null {
  let v = raw.replace(INVISIBLE, '').replace(/[\s\u00a0₪$€]/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(v)) {
    neg = true;
    v = v.slice(1, -1);
  }
  if (v.startsWith('-')) {
    neg = !neg;
    v = v.slice(1);
  } else if (v.endsWith('-')) {
    neg = !neg;
    v = v.slice(0, -1);
  }
  const lastDot = v.lastIndexOf('.');
  const lastComma = v.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0)
    v = lastComma > lastDot ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  else if (lastComma >= 0)
    v =
      /,\d{3}$/.test(v) && v.split(',').length >= 2 && !/,\d{1,2}$/.test(v)
        ? v.replace(/,/g, '')
        : v.replace(/,/g, '.');
  if (!/^\d+(\.\d+)?$/.test(v)) return null;
  return (neg ? '-' : '') + v;
}

/** ISO datetimes, dd/mm/yyyy, dd.mm.yyyy and Excel serial numbers → yyyy-mm-dd. */
export function normalizeDate(raw: string): string | null {
  const v = raw.replace(INVISIBLE, '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(v);
  if (m) {
    const y = (m[3] as string).length === 2 ? `20${m[3]}` : (m[3] as string);
    return `${y}-${(m[2] as string).padStart(2, '0')}-${(m[1] as string).padStart(2, '0')}`;
  }
  if (/^\d{5}(\.\d+)?$/.test(v)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(v)) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return null;
}
const isDateField = (f: string) =>
  /date$/i.test(f) || f === 'date' || f === 'eta' || f === 'acquired_on' || f === 'expected_close';

function buildInput(
  row: Record<string, unknown>,
  mapping: Record<string, string>,
  constants: Record<string, unknown>,
  schema: JsonSchema,
  companyId: string,
) {
  const input: Record<string, unknown> = { ...constants };
  for (const [field, col] of Object.entries(mapping)) {
    const raw = row[col];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const t = schema.properties?.[field]?.type;
    const types = Array.isArray(t) ? t : [t];
    let v = String(raw).replace(INVISIBLE, '').trim();
    if (NUMERIC.has(field)) v = normalizeNumber(v) ?? v;
    else if (isDateField(field)) v = normalizeDate(v) ?? v;
    input[field] = types.includes('boolean')
      ? ['1', 'true', 'yes', 'כן', 'y'].includes(v.toLowerCase())
      : types.includes('integer') || types.includes('number')
        ? Number(v.replace(/,/g, ''))
        : v;
  }
  input['companyId'] = companyId;
  return input;
}

const runInput = z.object({
  companyId: z.uuid(),
  source: z.string().min(1).max(60).default('file'),
  target: z.string().min(1).max(100),
  mapping: z.record(z.string(), z.string()),
  constants: z.record(z.string(), z.unknown()).default({}),
  /** Column that identifies a row in the source (e.g. Priority CUSTNAME); keeps re-runs idempotent. */
  keyColumn: z.string().min(1).max(100).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(5000),
  dryRun: z.boolean().default(true),
  /**
   * When checking a whole import: codes that earlier sheets of the same import will create
   * (customer, vendor, item, warehouse...). A check accepts references to them; a load never does.
   */
  coming: z.record(z.string(), z.array(z.string().max(200)).max(200_000)).default({}),
  /** The rows are the whole source table: keys imported before and absent now are reported missing. */
  fullSet: z.boolean().default(false),
});

/** Document targets: without an ID column a re-import would post them twice. */
const KEYED = new Set([
  'ar.openingInvoice',
  'ap.openingBill',
  'inv.openingStock',
  'ar.openingCredit',
]);

/** Targets that take all rows as one command (a trial balance is one opening entry). */
const AGGREGATE: Record<string, { array: string; fields: string[] }> = {
  'ledger.openingBalances': {
    array: 'lines',
    fields: ['accountCode', 'debit', 'credit', 'balance', 'currency', 'foreignAmount'],
  },
};

/** Linked records by code: input field → lookup (company, code) → id. */
const REFS: Record<string, { sql: string; what: string }> = {};
const ref = (fields: string[], sql: string, what: string) => {
  for (const f of fields) REFS[f] = { sql, what };
};
ref(
  ['customerId', 'customer_id'],
  'select id from ar.customer where company_id = $1 and code = $2',
  'customer',
);
ref(
  ['vendorId', 'vendor_id'],
  'select id from ap.vendor where company_id = $1 and code = $2',
  'vendor',
);
ref(
  ['itemId', 'item_id', 'kitItemId'],
  'select id from inv.item where company_id = $1 and sku = $2',
  'item',
);
ref(
  ['warehouseId', 'warehouse_id'],
  'select id from inv.warehouse where company_id = $1 and code = $2',
  'warehouse',
);
ref(
  ['department_id'],
  'select id from hr.department where company_id = $1 and (code = $2 or name = $2) limit 1',
  'department',
);
ref(
  ['employee_id', 'assignee_id'],
  'select id from hr.employee where company_id = $1 and (employee_no = $2 or full_name = $2) limit 1',
  'employee',
);
ref(
  ['project_id'],
  'select id from proj.project where company_id = $1 and (code = $2 or name = $2) limit 1',
  'project',
);
ref(
  ['category_id'],
  'select id from fa.category where company_id = $1 and name = $2 limit 1',
  'asset category',
);
ref(
  ['import_file_id'],
  'select id from imp.import_file where company_id = $1 and file_no = $2',
  'import file',
);
ref(
  ['lead_id'],
  'select id from crm.lead where company_id = $1 and (email = $2 or name = $2) limit 1',
  'lead',
);
ref(
  ['po_id'],
  'select id from purch.po where company_id = $1 and doc_no::text = $2',
  'purchase order',
);
ref(
  ['clearingAccountId', 'asset_account_id', 'accumulated_account_id', 'expense_account_id'],
  'select id from ledger.account where company_id = $1 and code = $2',
  'account',
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Replaces codes in linked fields with ids; returns an error message when one is not found. */
async function resolveRefs(
  c: PoolClient,
  companyId: string,
  input: Record<string, unknown>,
  cache: Map<string, string | null>,
  coming?: Map<string, Set<string>>,
): Promise<string | null> {
  for (const [field, r] of Object.entries(REFS)) {
    const v = input[field];
    if (typeof v !== 'string' || UUID.test(v)) continue;
    const k = `${field}|${v}`;
    if (!cache.has(k))
      cache.set(k, (await c.query<{ id: string }>(r.sql, [companyId, v])).rows[0]?.id ?? null);
    const id = cache.get(k);
    if (!id && coming?.get(r.what)?.has(v)) {
      input[field] = '00000000-0000-4000-8000-000000000000'; // created by an earlier sheet
      continue;
    }
    if (!id) return `${r.what} "${v}" not found: import ${r.what}s first`;
    input[field] = id;
  }
  return null;
}

async function touchKey(
  runtime: Deps['runtime'],
  session: { principalId: string; companyIds: string[] },
  x: { companyId: string; source: string; target: string },
  sourceKey: string,
  erp4Id: string | null,
  rowHash: string,
  changed: boolean,
) {
  await withSession(runtime, session, (c) =>
    c.query(
      `insert into mig.source_key (company_id, source, target, source_key, erp4_id, row_hash) values ($1,$2,$3,$4,$5,$6)
       on conflict (company_id, source, target, source_key) do update set last_seen_at = now(),
         row_hash = excluded.row_hash, erp4_id = coalesce(excluded.erp4_id, mig.source_key.erp4_id),
         changed_at = case when $7 then now() else mig.source_key.changed_at end`,
      [x.companyId, x.source, x.target, sourceKey, erp4Id, rowHash, changed],
    ),
  );
}

export function registerMigration(deps: Deps): void {
  const { catalog, runtime } = deps;
  const schemaOf = (target: string) =>
    (catalog.describe().commands.find((c) => c.name === target)?.input ?? {}) as JsonSchema;

  catalog.addCommand({
    name: 'migration.run',
    module: 'migration',
    summary:
      'Import rows (from a file or another system) into any command, with a field mapping. dryRun (default) validates every row without writing; then run for real. Re-running is safe.',
    input: runInput,
    operationKey: false,
    execute: async (raw, body) => {
      const actor = raw as Actor;
      const x = runInput.parse(body);
      if (!inCompany(actor.companyIds, x.companyId))
        throw Object.assign(new Error('forbidden'), { statusCode: 403 });
      const spec = catalog.commands.get(x.target);
      if (!spec || x.target.startsWith('migration.') || x.target.startsWith('auto.'))
        throw Object.assign(new Error(`cannot import into ${x.target}`), { statusCode: 422 });
      const session = { principalId: actor.userId, companyIds: actor.companyIds };
      const validator = spec.operationKey ? omitKey(spec.input) : spec.input;

      // A trial balance is one opening entry: every row is a line.
      if (AGGREGATE[x.target]) {
        const agg = AGGREGATE[x.target] as { array: string; fields: string[] };
        const lines = x.rows
          .map((row) => {
            const l: Record<string, unknown> = {};
            for (const f of agg.fields) {
              const col = x.mapping[f];
              const rawV = col
                ? String(row[col] ?? '')
                    .replace(INVISIBLE, '')
                    .trim()
                : '';
              const v =
                f === 'accountCode' || f === 'currency' ? rawV : (normalizeNumber(rawV) ?? rawV);
              if (v !== '' && Number(v) !== 0) l[f] = v;
            }
            // One signed balance column: positive = debit, negative = credit.
            if (l['balance'] !== undefined) {
              const b = String(l['balance']);
              if (b.startsWith('-')) l['credit'] = b.slice(1);
              else l['debit'] = b;
              delete l['balance'];
            }
            if (typeof l['credit'] === 'string' && l['credit'].startsWith('-')) {
              l['debit'] = l['credit'].slice(1);
              delete l['credit'];
            }
            return l;
          })
          .filter((l) => l['accountCode']);
        const input = { ...x.constants, [agg.array]: lines, companyId: x.companyId };
        const check = validator.safeParse(input);
        if (!check.success)
          return {
            replayed: false,
            result: {
              dryRun: x.dryRun,
              summary: {
                total: x.rows.length,
                valid: 0,
                created: 0,
                replayed: 0,
                updated: 0,
                changed: 0,
                failed: x.rows.length,
                missing: 0,
              },
              errors: check.error.issues
                .slice(0, 50)
                .map((e) => ({ row: 0, error: `${e.path.join('.')}: ${e.message}` })),
            },
          };
        if (x.dryRun) {
          // Plan the entry in a transaction that is rolled back: account checks and the clearing difference.
          class Rollback {
            value: Awaited<ReturnType<typeof planOpeningBalances>>;
            constructor(value: Awaited<ReturnType<typeof planOpeningBalances>>) {
              this.value = value;
            }
          }
          const plan = await withSession(runtime, session, async (c) => {
            throw new Rollback(
              await planOpeningBalances(c, { ...input, operationKey: 'dry-run' } as never),
            );
          }).catch((e: unknown) => {
            if (e instanceof Rollback) return e.value;
            throw Object.assign(new Error((e as Error).message), { statusCode: 422 });
          });
          return {
            replayed: false,
            result: {
              dryRun: true,
              toClearing: plan.toClearing,
              summary: {
                total: x.rows.length,
                valid: lines.length - plan.errors.length,
                created: 0,
                replayed: 0,
                updated: 0,
                changed: 0,
                failed: plan.errors.length,
                missing: 0,
              },
              errors: plan.errors.map((e) => ({ row: 0, error: e })),
            },
          };
        }
        const key = `mig:${createHash('sha256')
          // The constants (e.g. the opening date) are part of what is posted, so part of the key.
          .update(
            `${x.companyId}|${x.source}|${x.target}|${JSON.stringify(x.constants)}|${JSON.stringify(lines)}`,
          )
          .digest('hex')
          .slice(0, 40)}`;
        try {
          const r = await runCommand(deps, actor, x.target, input, key);
          await withSession(runtime, session, (c) =>
            c.query(
              `insert into mig.job (company_id, source, target, batch_key, mapping, total, created, replayed, failed, errors, ran_by)
               values ($1,$2,$3,$4,$5,$6,$7,$8,0,'[]',$9)`,
              [
                x.companyId,
                x.source,
                x.target,
                key.slice(4, 20),
                JSON.stringify(x.mapping),
                x.rows.length,
                r.replayed ? 0 : 1,
                r.replayed ? 1 : 0,
                actor.userId,
              ],
            ),
          );
          return {
            replayed: false,
            result: {
              dryRun: false,
              summary: {
                total: x.rows.length,
                valid: lines.length,
                created: r.replayed ? 0 : 1,
                replayed: r.replayed ? 1 : 0,
                updated: 0,
                changed: 0,
                failed: 0,
                missing: 0,
              },
              errors: [],
              outcome: r.result,
            },
          };
        } catch (err) {
          throw Object.assign(new Error((err as Error).message), { statusCode: 422 });
        }
      }

      if (KEYED.has(x.target) && !x.keyColumn)
        throw Object.assign(
          new Error(
            'choose the ID column (for example the document number): it prevents posting a document twice',
          ),
          { statusCode: 422 },
        );
      const schema = schemaOf(x.target);
      // A key may combine columns ("IVNUM+CUSTNAME"); blank and duplicate keys are errors.
      const keyCols = x.keyColumn ? x.keyColumn.split('+').map((k) => k.trim()) : [];
      const keyOf = (row: Record<string, unknown>) =>
        keyCols
          .map((k) =>
            String(row[k] ?? '')
              .replace(INVISIBLE, '')
              .trim(),
          )
          .join('|');
      const keyCount = new Map<string, number>();
      for (const row of x.rows)
        if (keyCols.length) keyCount.set(keyOf(row), (keyCount.get(keyOf(row)) ?? 0) + 1);
      const results: { row: number; ok: boolean; replayed?: boolean; error?: string }[] = [];
      const changedRows: { row: number; key: string }[] = [];
      let created = 0;
      let replayed = 0;
      let updated = 0;
      const refCache = new Map<string, string | null>();
      const coming = new Map(
        Object.entries(x.coming).map(([what, codes]) => [what, new Set(codes)] as const),
      );
      const seenKeys: string[] = [];
      const updateCmd = x.target.endsWith('.create')
        ? x.target.replace(/\.create$/, '.update')
        : null;
      for (const [i, row] of x.rows.entries()) {
        const rowKey = keyCols.length ? keyOf(row) : '';
        if (keyCols.length) {
          if (keyCols.some((k) => String(row[k] ?? '').trim() === '')) {
            results.push({
              row: i + 1,
              ok: false,
              error: `the ID column (${x.keyColumn}) is empty`,
            });
            continue;
          }
          // Present in the source, even if it fails below: never reported as deleted.
          seenKeys.push(rowKey);
          if ((keyCount.get(rowKey) ?? 0) > 1) {
            results.push({
              row: i + 1,
              ok: false,
              error: `the ID "${rowKey}" appears more than once in this file; use a column (or columns) that is unique`,
            });
            continue;
          }
        }
        const input = buildInput(row, x.mapping, x.constants, schema, x.companyId);
        // Linked records arrive by code (customer code, SKU...): resolve them to ids.
        const missingRef = await withSession(runtime, session, (c) =>
          resolveRefs(c, x.companyId, input, refCache, x.dryRun ? coming : undefined),
        );
        if (missingRef) {
          results.push({ row: i + 1, ok: false, error: missingRef });
          continue;
        }
        const check = validator.safeParse(input);
        if (!check.success) {
          results.push({
            row: i + 1,
            ok: false,
            error: check.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; '),
          });
          continue;
        }
        if (x.dryRun) {
          results.push({ row: i + 1, ok: true });
          continue;
        }
        const sourceId = keyCols.length ? rowKey : JSON.stringify(row);
        const rowHash = createHash('sha256')
          .update(JSON.stringify(Object.entries(input).sort()))
          .digest('hex');
        const key = `mig:${createHash('sha256').update(`${x.companyId}|${x.source}|${x.target}|${sourceId}`).digest('hex').slice(0, 40)}`;
        try {
          const known = x.keyColumn
            ? (
                await withSession(runtime, session, (c) =>
                  c.query<{ row_hash: string; erp4_id: string | null }>(
                    'select row_hash, erp4_id from mig.source_key where company_id = $1 and source = $2 and target = $3 and source_key = $4',
                    [x.companyId, x.source, x.target, sourceId],
                  ),
                )
              ).rows[0]
            : undefined;
          if (known && known.row_hash === rowHash) {
            replayed++;
            results.push({ row: i + 1, ok: true, replayed: true });
            await touchKey(runtime, session, x, sourceId, null, rowHash, false);
            continue;
          }
          if (known) {
            // Changed in the source since the last import.
            if (updateCmd && catalog.commands.has(updateCmd) && known.erp4_id) {
              await runCommand(
                deps,
                actor,
                updateCmd,
                { ...input, id: known.erp4_id },
                `${key}:u:${known.row_hash.slice(0, 8)}:${rowHash.slice(0, 12)}`,
              );
              updated++;
              results.push({ row: i + 1, ok: true });
              await touchKey(runtime, session, x, sourceId, known.erp4_id, rowHash, true);
            } else {
              changedRows.push({ row: i + 1, key: sourceId });
              results.push({ row: i + 1, ok: true });
            }
            continue;
          }
          const r = await runCommand(deps, actor, x.target, input, key);
          if (r.replayed) replayed++;
          else created++;
          results.push({ row: i + 1, ok: true, replayed: r.replayed });
          if (x.keyColumn) {
            const out = (r.result ?? {}) as Record<string, unknown>;
            const id =
              String(out['id'] ?? out['invoiceId'] ?? out['moveId'] ?? out['billId'] ?? '') || null;
            await touchKey(runtime, session, x, sourceId, id, rowHash, false);
          }
        } catch (err) {
          const e = err as { code?: string; message?: string };
          const msg =
            typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && e.code !== 'P0001'
              ? e.code === '23505'
                ? 'already exists'
                : 'the row was refused'
              : (e.message ?? 'failed');
          results.push({ row: i + 1, ok: false, error: msg.slice(0, 300) });
        }
      }
      // A full read of the source tells what was deleted there since the last import.
      let missing: string[] = [];
      if (!x.dryRun && x.fullSet && x.keyColumn) {
        missing = (
          await withSession(runtime, session, (c) =>
            c.query<{ source_key: string }>(
              'select source_key from mig.source_key where company_id = $1 and source = $2 and target = $3 and not (source_key = any ($4::text[]))',
              [x.companyId, x.source, x.target, seenKeys],
            ),
          )
        ).rows.map((r) => r.source_key);
      }
      const failed = results.filter((r) => !r.ok);
      const summary = {
        total: x.rows.length,
        valid: results.filter((r) => r.ok).length,
        created,
        replayed,
        updated,
        changed: changedRows.length,
        failed: failed.length,
        missing: missing.length,
      };
      if (!x.dryRun) {
        await withSession(runtime, session, (c) =>
          c.query(
            `insert into mig.job (company_id, source, target, batch_key, mapping, total, created, replayed, failed, errors, ran_by)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [
              x.companyId,
              x.source,
              x.target,
              createHash('sha256').update(JSON.stringify(x.mapping)).digest('hex').slice(0, 16),
              JSON.stringify(x.mapping),
              summary.total,
              created,
              replayed,
              failed.length,
              JSON.stringify(failed.slice(0, 200)),
              actor.userId,
            ],
          ),
        );
      }
      return {
        replayed: false,
        result: {
          dryRun: x.dryRun,
          summary,
          errors: failed.slice(0, 200),
          changed: changedRows.slice(0, 200),
          missing: missing.slice(0, 200),
        },
      };
    },
  });

  // Targets with their input fields and a suggested mapping for given headers.
  const suggestInput = z.object({
    companyId: z.uuid(),
    target: z.string(),
    headers: z.array(z.string()).max(500),
  });
  catalog.addCommand({
    name: 'migration.suggest',
    module: 'migration',
    summary: 'Suggest how source columns map to a target command’s fields (no writes).',
    input: suggestInput,
    operationKey: false,
    execute: async (raw, body) => {
      const actor = raw as Actor;
      const x = suggestInput.parse(body);
      if (!inCompany(actor.companyIds, x.companyId))
        throw Object.assign(new Error('forbidden'), { statusCode: 403 });
      const agg = AGGREGATE[x.target];
      if (agg)
        return {
          replayed: false,
          result: {
            fields: [...agg.fields, 'date'],
            required: ['accountCode', 'date'],
            mapping: suggestMapping(x.headers, agg.fields),
            aggregate: true,
          },
        };
      const schema = schemaOf(x.target);
      const fields = Object.keys(schema.properties ?? {}).filter((f) => f !== 'companyId');
      return {
        replayed: false,
        result: {
          fields,
          required: (schema.required ?? []).filter((f) => f !== 'companyId'),
          mapping: suggestMapping(x.headers, fields),
        },
      };
    },
  });

  deps.app.get('/v1/migration/jobs', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const companyId = z.uuid().parse((req.query as { companyId?: string }).companyId);
    if (!inCompany(actor.companyIds, companyId))
      return reply.code(403).send({ error: 'forbidden' });
    return withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      async (c) =>
        (
          await c.query(
            'select id, source, target, total, created, replayed, failed, errors, ran_at from mig.job where company_id = $1 order by ran_at desc limit 100',
            [companyId],
          )
        ).rows,
    );
  });
}
