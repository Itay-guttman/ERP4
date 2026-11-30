import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { createVendor, payBills, recordBill } from '@erp4/ap';
import { createAccount, rateOn } from '@erp4/ledger';
import { createPO, matchBill } from '@erp4/purchasing';

/**
 * The Spend apps' domain commands: approvals shared by all three, Procure (request -> quotes ->
 * PO), AP capture (file -> fields -> match -> approve -> bill -> payment) and Expense (receipt ->
 * report -> approve -> bill to the employee -> reimbursement). Money goes to the books only through
 * the AP and purchasing modules (recordBill, matchBill, payBills), never here (invariant 1).
 * Every write here marks the transaction as a system write, which the guard triggers of migration
 * 0073 require for status, totals and links.
 */

export class SpendError extends Error {}

const ccy = z.string().regex(/^[A-Z]{3}$/);
const dec = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const rateIn = z.string().regex(/^\d{1,10}(\.\d{1,10})?$/);

/** Status, totals and links may be written in this transaction (the guard triggers check it). */
export async function asSystem(c: PoolClient): Promise<void> {
  await c.query("select set_config('spend.system', 'on', true)");
}

async function functional(c: PoolClient, companyId: string): Promise<string> {
  const r = await c.query<{ functional_currency: string }>(
    'select functional_currency from ledger.company_settings where company_id = $1',
    [companyId],
  );
  const fc = r.rows[0]?.functional_currency;
  if (!fc) throw new SpendError('the company has no books yet');
  return fc;
}

async function accountByCode(c: PoolClient, companyId: string, code: string) {
  const r = await c.query<{ id: string }>(
    'select id from ledger.account where company_id = $1 and code = $2',
    [companyId, code],
  );
  return r.rows[0]?.id ?? null;
}

// ------------------------------------------------------------------ settings and setup

export const settingsInput = z.object({
  companyId: z.uuid(),
  mileageRate: dec.optional(),
  cardVendorId: z.uuid().nullable().optional(),
  defaultAccountId: z.uuid().nullable().optional(),
});

export async function getSettings(c: PoolClient, companyId: string) {
  const r = await c.query<{
    mileage_rate: string;
    card_vendor_id: string | null;
    default_account_id: string | null;
  }>(
    'select mileage_rate, card_vendor_id, default_account_id from spend.settings where company_id = $1',
    [companyId],
  );
  const s = r.rows[0];
  return {
    mileageRate: s ? new Decimal(s.mileage_rate).toFixed() : '0',
    cardVendorId: s?.card_vendor_id ?? null,
    defaultAccountId: s?.default_account_id ?? (await accountByCode(c, companyId, '6100')),
  };
}

export async function setSettings(c: PoolClient, raw: z.input<typeof settingsInput>) {
  const x = settingsInput.parse(raw);
  await c.query(
    `insert into spend.settings (company_id, mileage_rate, card_vendor_id, default_account_id)
     values ($1, coalesce($2::numeric, 0), $3, $4)
     on conflict (company_id) do update set
       mileage_rate = coalesce($2::numeric, spend.settings.mileage_rate),
       card_vendor_id = case when $5 then $3::uuid else spend.settings.card_vendor_id end,
       default_account_id = case when $6 then $4::uuid else spend.settings.default_account_id end`,
    [
      x.companyId,
      x.mileageRate ?? null,
      x.cardVendorId ?? null,
      x.defaultAccountId ?? null,
      x.cardVendorId !== undefined,
      x.defaultAccountId !== undefined,
    ],
  );
  return getSettings(c, x.companyId);
}

/** Expense accounts and starter categories (idempotent): travel, meals, office, software, car, services. */
const STARTER: [string, string, string, string | null][] = [
  ['6200', 'נסיעות ולינה', 'Travel and lodging', null],
  ['6210', 'כיבוד וארוחות', 'Meals and entertainment', '400'],
  ['6220', 'ציוד משרדי', 'Office supplies', null],
  ['6230', 'תוכנה ומנויים', 'Software and subscriptions', null],
  ['6240', 'רכב ונסיעות', 'Car and mileage', null],
  ['6250', 'שירותים מקצועיים', 'Professional services', null],
];

export async function setupSpend(
  c: PoolClient,
  companyId: string,
  by: string,
  lang: 'he' | 'en' = 'he',
): Promise<{ categories: number; byCode: Record<string, string> }> {
  const has = await c.query('select 1 from exp.category where company_id = $1 limit 1', [
    companyId,
  ]);
  let n = 0;
  for (const [code, he, en, max] of STARTER) {
    const id =
      (await accountByCode(c, companyId, code)) ??
      (
        await createAccount(c, {
          companyId,
          code,
          // The main name in the company's language (an English company has no Hebrew).
          nameHe: lang === 'he' ? he : en,
          nameEn: en,
          type: 'expense',
        })
      ).id;
    if (has.rowCount) continue;
    await c.query(
      `insert into exp.category (company_id, created_by, name, account_id, max_amount, receipt_over)
       values ($1, $2, $3, $4, $5, $6)`,
      [companyId, by, lang === 'he' ? he : en, id, max, lang === 'he' ? '325' : '75'],
    );
    n++;
  }
  await c.query(
    `insert into spend.settings (company_id, mileage_rate, default_account_id)
     values ($1, $2, $3) on conflict (company_id) do nothing`,
    [companyId, lang === 'he' ? '2.5' : '0.7', await accountByCode(c, companyId, '6100')],
  );
  // The company's categories by the code of their account (the first of each), for callers.
  const byCode = await c.query<{ code: string; id: string }>(
    `select distinct on (a.code) a.code, k.id from exp.category k join ledger.account a on a.id = k.account_id
      where k.company_id = $1 and k.archived_at is null order by a.code, k.created_at`,
    [companyId],
  );
  return { categories: n, byCode: Object.fromEntries(byCode.rows.map((r) => [r.code, r.id])) };
}

// ------------------------------------------------------------------ approvals

export type DocKind = 'request' | 'invoice' | 'expense';

const DOCS: Record<
  DocKind,
  { table: string; col: string; pending: string; open: string[]; label: string }
> = {
  request: {
    table: 'proc.request',
    col: 'request_id',
    pending: 'pending',
    open: ['draft', 'rejected'],
    label: 'purchase request',
  },
  invoice: {
    table: 'apinv.invoice',
    col: 'invoice_id',
    pending: 'pending',
    open: ['review', 'rejected'],
    label: 'invoice',
  },
  expense: {
    table: 'exp.report',
    col: 'report_id',
    pending: 'submitted',
    open: ['draft', 'rejected'],
    label: 'expense report',
  },
};

export const submitInput = z.object({
  companyId: z.uuid(),
  kind: z.enum(['request', 'invoice', 'expense']),
  id: z.uuid(),
});

async function lockDoc(c: PoolClient, kind: DocKind, companyId: string, id: string) {
  const d = DOCS[kind];
  const r = await c.query<{
    status: string;
    total: string | null;
    created_by: string;
    currency: string | null;
  }>(
    `select status, total::text as total, created_by, currency from ${d.table}
      where id = $1 and company_id = $2 and archived_at is null for update`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new SpendError(`${d.label} not found`);
  return row;
}

/** Sends a document into its approval chain (or approves it at once when no rule applies). */
export async function submit(
  c: PoolClient,
  raw: z.input<typeof submitInput>,
  by: string,
  /** Submitted by an API token or AI agent: never approved without a person. */
  agent = false,
): Promise<{ id: string; status: string; steps: number }> {
  const x = submitInput.parse(raw);
  await asSystem(c);
  const d = DOCS[x.kind];
  const doc = await lockDoc(c, x.kind, x.companyId, x.id);
  if (!d.open.includes(doc.status))
    throw new SpendError(
      `the ${d.label} is ${doc.status}; only ${d.open.join(' or ')} ones are submitted`,
    );
  let extra: string | null = null;
  if (x.kind === 'request') extra = await checkRequest(c, x.companyId, x.id);
  if (x.kind === 'invoice') await checkInvoice(c, x.companyId, x.id);
  if (x.kind === 'expense') await checkReport(c, x.companyId, x.id);
  const fresh = await lockDoc(c, x.kind, x.companyId, x.id);
  const amount = new Decimal(fresh.total ?? 0);
  // Rule amounts are in the company's currency: a foreign document is converted at the latest
  // rate, and with no rate every rule applies (the stricter path).
  const fc = await functional(c, x.companyId);
  let inFc: Decimal | null = amount;
  if (fresh.currency && fresh.currency !== fc) {
    const rate = await rateOn(c, fresh.currency, fc, new Date().toISOString().slice(0, 10));
    inFc = rate ? amount.times(rate.value) : null;
  }
  const rules = await c.query<{ step: string; approver_id: string | null }>(
    `select step::text, approver_id from spend.approval_rule
      where company_id = $1 and doc_kind = $2 and archived_at is null and ($3::numeric is null or min_amount <= $3)
      order by step, created_at`,
    [x.companyId, x.kind, inFc ? inFc.toFixed() : null],
  );
  const steps = rules.rows.map((r) => ({
    step: Number(r.step),
    approver: r.approver_id,
    note: null as string | null,
  }));
  // Over budget: an owner approves last, whatever the rules say.
  if (extra)
    steps.push({ step: Math.max(0, ...steps.map((s) => s.step)) + 1, approver: null, note: extra });
  // An agent's document always reaches a person.
  if (agent && !steps.length)
    steps.push({ step: 1, approver: null, note: 'submitted by an agent' });
  if (!steps.length) {
    await c.query(`update ${d.table} set status = 'approved' where id = $1`, [x.id]);
    return { id: x.id, status: 'approved', steps: 0 };
  }
  const first = Math.min(...steps.map((s) => s.step));
  for (const s of steps)
    await c.query(
      `insert into spend.approval (company_id, created_by, ${d.col}, step, amount, approver_id, status, comment)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        x.companyId,
        by,
        x.id,
        s.step,
        amount.toFixed(),
        s.approver,
        s.step === first ? 'pending' : 'waiting',
        s.note,
      ],
    );
  await c.query(`update ${d.table} set status = $2 where id = $1`, [x.id, d.pending]);
  return { id: x.id, status: d.pending, steps: steps.length };
}

export const decideInput = z
  .object({
    companyId: z.uuid(),
    /** The step to decide (from the approvals queue), or the document by kind and id. */
    approvalId: z.uuid().optional(),
    kind: z.enum(['request', 'invoice', 'expense']).optional(),
    id: z.uuid().optional(),
    comment: z.string().max(500).optional(),
  })
  .refine((x) => x.approvalId || (x.kind && x.id), 'give approvalId, or kind and id');

async function whoIs(c: PoolClient, companyId: string, userId: string) {
  const u = await c.query<{ email: string; display_name: string }>(
    'select email::text, display_name from core.app_user where id = $1',
    [userId],
  );
  const owner = await c.query(
    `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
      where ur.user_id = $1 and ur.company_id = $2 and r.key = 'owner' limit 1`,
    [userId, companyId],
  );
  const emp = u.rows[0]
    ? await c.query<{ id: string }>(
        'select id from hr.employee where company_id = $1 and lower(email) = lower($2)',
        [companyId, u.rows[0].email],
      )
    : { rows: [] };
  return {
    name: u.rows[0]?.display_name || u.rows[0]?.email || 'unknown',
    owner: Boolean(owner.rowCount),
    employees: emp.rows.map((r) => r.id),
  };
}

/** Approves or rejects the pending step of a document as the signed-in person. */
export async function decide(
  c: PoolClient,
  raw: z.input<typeof decideInput>,
  by: string,
  approve: boolean,
): Promise<{ id: string; status: string }> {
  const x = decideInput.parse(raw);
  await asSystem(c);
  let kind = x.kind as DocKind | undefined;
  let docId = x.id;
  if (x.approvalId) {
    const a = await c.query<{
      request_id: string | null;
      invoice_id: string | null;
      report_id: string | null;
    }>(
      'select request_id, invoice_id, report_id from spend.approval where id = $1 and company_id = $2',
      [x.approvalId, x.companyId],
    );
    const row = a.rows[0];
    if (!row) throw new SpendError('approval step not found');
    [kind, docId] = row.request_id
      ? ['request', row.request_id]
      : row.invoice_id
        ? ['invoice', row.invoice_id]
        : ['expense', row.report_id as string];
  }
  const k = kind as DocKind;
  const d = DOCS[k];
  const doc = await lockDoc(c, k, x.companyId, docId as string);
  if (doc.status !== d.pending) throw new SpendError(`the ${d.label} is not waiting for approval`);
  const me = await whoIs(c, x.companyId, by);
  const pending = (
    await c.query<{ id: string; step: string; approver_id: string | null }>(
      `select id, step::text, approver_id from spend.approval where ${d.col} = $1 and status = 'pending'
        ${x.approvalId ? 'and id = $2' : ''} order by created_at`,
      x.approvalId ? [docId, x.approvalId] : [docId],
    )
  ).rows;
  if (!pending.length) throw new SpendError('this step is not waiting for a decision');
  const mine =
    pending.find((p) => p.approver_id && me.employees.includes(p.approver_id)) ??
    pending.find((p) => !p.approver_id && me.owner) ??
    (me.owner ? pending[0] : undefined);
  if (!mine)
    throw new SpendError(
      'you are not the approver of this step (the approver is the employee with your email, or an owner)',
    );
  // Segregation of duties: nobody approves what they created, unless they own the company.
  if (approve && doc.created_by === by && !me.owner)
    throw new SpendError('you created this document, so someone else approves it');
  // Nor what they asked for or are reimbursed for.
  if (approve && !me.owner && k !== 'invoice') {
    const r = await c.query<{ who: string | null }>(
      k === 'request'
        ? 'select requester_id as who from proc.request where id = $1'
        : 'select employee_id as who from exp.report where id = $1',
      [docId],
    );
    const who = r.rows[0]?.who;
    if (who && me.employees.includes(who))
      throw new SpendError('this document is yours, so someone else approves it');
  }
  await c.query(
    `update spend.approval set status = $2, decided_by = $3, decided_on = current_date,
       comment = coalesce($4, comment) where id = $1`,
    [mine.id, approve ? 'approved' : 'rejected', me.name, x.comment ?? null],
  );
  if (!approve) {
    await c.query(
      `update spend.approval set status = 'skipped' where ${d.col} = $1 and status in ('pending', 'waiting')`,
      [docId],
    );
    await c.query(`update ${d.table} set status = 'rejected' where id = $1`, [docId]);
    return { id: docId as string, status: 'rejected' };
  }
  // One approver per step is enough: the others of the step are skipped.
  await c.query(
    `update spend.approval set status = 'skipped' where ${d.col} = $1 and status = 'pending' and step = $2`,
    [docId, mine.step],
  );
  const next = await c.query<{ step: string }>(
    `select min(step)::text as step from spend.approval where ${d.col} = $1 and status = 'waiting'`,
    [docId],
  );
  if (next.rows[0]?.step) {
    await c.query(
      `update spend.approval set status = 'pending' where ${d.col} = $1 and status = 'waiting' and step = $2`,
      [docId, next.rows[0].step],
    );
    return { id: docId as string, status: d.pending };
  }
  await c.query(`update ${d.table} set status = 'approved' where id = $1`, [docId]);
  return { id: docId as string, status: 'approved' };
}

// ------------------------------------------------------------------ Procure

/** A request needs lines; returns a note when it takes its budget over (an owner then approves). */
async function checkRequest(c: PoolClient, companyId: string, id: string): Promise<string | null> {
  const r = await c.query<{ budget_id: string | null; total: string; n: string }>(
    `select r.budget_id, r.total::text,
            (select count(*) from proc.request_line l where l.request_id = r.id and l.archived_at is null)::text as n
       from proc.request r where r.id = $1`,
    [id],
  );
  const row = r.rows[0];
  if (!row || row.n === '0') throw new SpendError('add at least one line to the request');
  if (!row.budget_id) return null;
  const b = await c.query<{ amount: string; used: string }>(
    `select b.amount::text,
            coalesce((select sum(x.total) from proc.request x where x.budget_id = b.id and x.id <> $2
                       and x.archived_at is null and x.status in ('pending', 'approved', 'ordered')), 0)::text as used
       from proc.budget b where b.id = $1 and b.company_id = $3`,
    [row.budget_id, id, companyId],
  );
  const bud = b.rows[0];
  if (!bud) return null;
  const left = new Decimal(bud.amount).minus(bud.used);
  return new Decimal(row.total).greaterThan(left)
    ? `over budget: ${left.toFixed(2)} left, the request is ${new Decimal(row.total).toFixed(2)}`
    : null;
}

export const createPoInput = z.object({
  companyId: z.uuid(),
  id: z.uuid(),
  poDate: z.iso.date(),
});

/** Turns an approved request into a purchase order (purch.po), which receipts and AP then match. */
export async function poFromRequest(c: PoolClient, raw: z.input<typeof createPoInput>, by: string) {
  const x = createPoInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{ status: string; vendor_id: string | null; currency: string | null }>(
    `select status, vendor_id, currency from proc.request
      where id = $1 and company_id = $2 and archived_at is null for update`,
    [x.id, x.companyId],
  );
  const req = r.rows[0];
  if (!req) throw new SpendError('purchase request not found');
  if (req.status !== 'approved')
    throw new SpendError('only an approved request becomes a purchase order');
  if (!req.vendor_id) throw new SpendError('choose the vendor first (or award a quote)');
  const lines = await c.query<{
    item_id: string | null;
    warehouse_id: string | null;
    qty: string;
    unit_price: string;
    description: string;
  }>(
    `select item_id, warehouse_id, qty::text, unit_price::text, description from proc.request_line
      where request_id = $1 and archived_at is null order by created_at, id`,
    [x.id],
  );
  const missing = lines.rows.find((l) => !l.item_id);
  if (missing) throw new SpendError(`choose an item for the line "${missing.description}"`);
  const wh = await c.query<{ id: string }>(
    'select id from inv.warehouse where company_id = $1 order by code limit 1',
    [x.companyId],
  );
  const po = await createPO(
    c,
    {
      companyId: x.companyId,
      vendorId: req.vendor_id,
      poDate: x.poDate,
      currency: req.currency ?? (await functional(c, x.companyId)),
      operationKey: `proc.request:${x.id}`,
      lines: lines.rows.map((l) => {
        const warehouseId = l.warehouse_id ?? wh.rows[0]?.id;
        if (!warehouseId) throw new SpendError('the company has no warehouse to receive into');
        return { itemId: l.item_id as string, warehouseId, qty: l.qty, unitPrice: l.unit_price };
      }),
    },
    by,
  );
  await c.query(`update proc.request set status = 'ordered', po_id = $2 where id = $1`, [
    x.id,
    po.id,
  ]);
  return { id: x.id, poId: po.id, poNo: po.docNo };
}

export const idInput = z.object({ companyId: z.uuid(), id: z.uuid() });

export async function cancelRequest(c: PoolClient, raw: z.input<typeof idInput>) {
  const x = idInput.parse(raw);
  await asSystem(c);
  const doc = await lockDoc(c, 'request', x.companyId, x.id);
  if (!['draft', 'rejected', 'approved'].includes(doc.status))
    throw new SpendError(`a ${doc.status} request cannot be cancelled`);
  await c.query(`update proc.request set status = 'cancelled' where id = $1`, [x.id]);
  return { id: x.id, status: 'cancelled' };
}

/** Awards one quote of an open RFQ: the others are declined and the request takes its vendor. */
export async function awardQuote(c: PoolClient, raw: z.input<typeof idInput>) {
  const x = idInput.parse(raw);
  await asSystem(c);
  const q = await c.query<{ rfq_id: string; vendor_id: string; status: string }>(
    'select rfq_id, vendor_id, status from proc.quote where id = $1 and company_id = $2 and archived_at is null',
    [x.id, x.companyId],
  );
  const quote = q.rows[0];
  if (!quote) throw new SpendError('quote not found');
  const f = await c.query<{ status: string; request_id: string | null }>(
    'select status, request_id from proc.rfq where id = $1 for update',
    [quote.rfq_id],
  );
  if (f.rows[0]?.status !== 'open') throw new SpendError('the request for quote is no longer open');
  if (f.rows[0].request_id) {
    const r = await c.query<{ status: string }>('select status from proc.request where id = $1', [
      f.rows[0].request_id,
    ]);
    if (r.rows[0] && !['draft', 'rejected'].includes(r.rows[0].status))
      throw new SpendError(
        `the purchase request is ${r.rows[0].status}: award quotes before it is submitted`,
      );
  }
  await c.query(
    `update proc.quote set status = case when id = $1 then 'awarded' else 'declined' end
      where rfq_id = $2 and archived_at is null`,
    [x.id, quote.rfq_id],
  );
  await c.query(`update proc.rfq set status = 'awarded' where id = $1`, [quote.rfq_id]);
  if (f.rows[0].request_id)
    await c.query(`update proc.request set vendor_id = $2 where id = $1`, [
      f.rows[0].request_id,
      quote.vendor_id,
    ]);
  return { id: x.id, rfqId: quote.rfq_id, vendorId: quote.vendor_id };
}

// ------------------------------------------------------------------ files (the archive)

const MIMES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export const uploadInput = z.object({
  companyId: z.uuid(),
  name: z.string().trim().min(1).max(200),
  mime: z.enum(MIMES),
  /** The file, base64 (up to 10 MB). */
  data: z.string().min(4).max(14_000_000),
  kind: z.enum(['invoice', 'receipt', 'quote', 'other']).default('other'),
});

/** The file really is what its type says (magic bytes): a renamed script is refused. */
function sniff(buf: Buffer, mime: (typeof MIMES)[number]): boolean {
  const head = buf.subarray(0, 12);
  switch (mime) {
    case 'application/pdf':
      return head.subarray(0, 5).toString('latin1') === '%PDF-';
    case 'image/png':
      return head
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/webp':
      return (
        head.subarray(0, 4).toString('latin1') === 'RIFF' &&
        head.subarray(8, 12).toString('latin1') === 'WEBP'
      );
    case 'image/gif':
      return head.subarray(0, 4).toString('latin1') === 'GIF8';
  }
}

/** Archives a file as received. The same file twice is stored once (by its SHA-256). */
export async function storeFile(
  c: PoolClient,
  raw: z.input<typeof uploadInput>,
  by: string,
): Promise<{ id: string; sha256: string; existing: boolean }> {
  const x = uploadInput.parse(raw);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(x.data)) throw new SpendError('the file is not valid base64');
  const buf = Buffer.from(x.data, 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) throw new SpendError('files are up to 10 MB');
  if (!sniff(buf, x.mime)) throw new SpendError(`the file is not a ${x.mime} file`);
  const sha = createHash('sha256').update(buf).digest('hex');
  await c.query("select pg_advisory_xact_lock(hashtext('spend.file:' || $1 || ':' || $2))", [
    x.companyId,
    sha,
  ]);
  const prev = await c.query<{ id: string }>(
    'select id from spend.file where company_id = $1 and sha256 = $2',
    [x.companyId, sha],
  );
  if (prev.rows[0]) return { id: prev.rows[0].id, sha256: sha, existing: true };
  const f = await c.query<{ id: string }>(
    `insert into spend.file (company_id, created_by, name, mime, size, sha256, kind)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [x.companyId, by, x.name, x.mime, buf.length, sha, x.kind],
  );
  const id = f.rows[0]?.id as string;
  await c.query('insert into spend.file_blob (file_id, company_id, content) values ($1, $2, $3)', [
    id,
    x.companyId,
    buf,
  ]);
  return { id, sha256: sha, existing: false };
}

export async function readFile(c: PoolClient, companyId: string, id: string) {
  const r = await c.query<{ name: string; mime: string; content: Buffer }>(
    `select f.name, f.mime, b.content from spend.file f join spend.file_blob b on b.file_id = f.id
      where f.id = $1 and f.company_id = $2`,
    [id, companyId],
  );
  return r.rows[0] ?? null;
}

// ------------------------------------------------------------------ AP capture

/** What the AI read from an invoice (packages/ai extractInvoice), or null when no AI ran. */
export interface InvoiceRead {
  vendorName: string | null;
  vendorTaxId: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string | null;
  subtotal: string | null;
  tax: string | null;
  total: string | null;
  allocationNumber: string | null;
  poNumber: string | null;
  lines: { description: string; qty: string | null; unitPrice: string | null; amount: string }[];
  confidence: number;
  issues: string[];
}

export const captureInput = z.object({
  companyId: z.uuid(),
  fileId: z.uuid(),
  source: z.enum(['upload', 'email', 'api']).default('upload'),
});

/** The vendor by tax id, else by exact name (Hebrew or English, any case). */
async function findVendor(c: PoolClient, companyId: string, read: InvoiceRead) {
  const digits = (read.vendorTaxId ?? '').replace(/\D/g, '');
  if (digits.length >= 5) {
    const r = await c.query<{ id: string }>(
      `select id from ap.vendor where company_id = $1 and regexp_replace(coalesce(vat_id, ''), '\\D', '', 'g') = $2 limit 2`,
      [companyId, digits],
    );
    if (r.rows.length === 1) return r.rows[0]?.id as string;
  }
  if (read.vendorName) {
    const r = await c.query<{ id: string }>(
      `select id from ap.vendor where company_id = $1
         and (lower(name_he) = lower($2) or lower(name_en) = lower($2)) limit 2`,
      [companyId, read.vendorName.trim()],
    );
    if (r.rows.length === 1) return r.rows[0]?.id as string;
  }
  return null;
}

/** The account the vendor's last bill was coded to (how Stampli's AI learns), else the default. */
async function codingFor(c: PoolClient, companyId: string, vendorId: string | null) {
  if (vendorId) {
    const r = await c.query<{ expense_account_id: string }>(
      `select l.expense_account_id from ap.bill_line l join ap.bill b on b.id = l.bill_id
        where b.company_id = $1 and b.vendor_id = $2 order by b.bill_date desc, b.doc_no desc, l.line_no limit 1`,
      [companyId, vendorId],
    );
    if (r.rows[0]) return r.rows[0].expense_account_id;
  }
  return (await getSettings(c, companyId)).defaultAccountId;
}

/** Another live invoice or a recorded bill with the same vendor and number, or the same file. */
async function duplicateOf(
  c: PoolClient,
  companyId: string,
  id: string | null,
  vendorId: string | null,
  invoiceNo: string | null,
  fileId: string | null,
): Promise<string | null> {
  if (fileId) {
    const f = await c.query<{ doc_no: string }>(
      `select doc_no from apinv.invoice where company_id = $1 and file_id = $2 and archived_at is null
         and ($3::uuid is null or id <> $3) and status not in ('rejected', 'duplicate') limit 1`,
      [companyId, fileId, id],
    );
    if (f.rows[0]) return `the same file is already ${f.rows[0].doc_no}`;
  }
  if (vendorId && invoiceNo) {
    const r = await c.query<{ doc_no: string }>(
      `select doc_no from apinv.invoice where company_id = $1 and vendor_id = $2 and lower(invoice_no) = lower($3)
         and archived_at is null and ($4::uuid is null or id <> $4) and status not in ('rejected', 'duplicate') limit 1`,
      [companyId, vendorId, invoiceNo, id],
    );
    if (r.rows[0]) return `the vendor's invoice ${invoiceNo} is already ${r.rows[0].doc_no}`;
    const b = await c.query<{ doc_no: string }>(
      'select doc_no::text from ap.bill where company_id = $1 and vendor_id = $2 and lower(vendor_invoice_no) = lower($3) limit 1',
      [companyId, vendorId, invoiceNo],
    );
    if (b.rows[0])
      return `the vendor's invoice ${invoiceNo} is already recorded as bill ${b.rows[0].doc_no}`;
  }
  return null;
}

async function poByNumber(
  c: PoolClient,
  companyId: string,
  vendorId: string | null,
  no: string | null,
) {
  const n = (no ?? '').replace(/\D/g, '');
  if (!vendorId || !n) return null;
  const r = await c.query<{ id: string }>(
    'select id from purch.po where company_id = $1 and vendor_id = $2 and doc_no::text = $3',
    [companyId, vendorId, String(Number(n))],
  );
  return r.rows[0]?.id ?? null;
}

/** Fills an invoice from what the AI read: vendor, coding, PO, lines; marks duplicates. */
async function applyRead(
  c: PoolClient,
  companyId: string,
  id: string,
  fileId: string | null,
  read: InvoiceRead | null,
  aiError: string | null,
  by: string,
): Promise<{ status: string }> {
  const fc = await functional(c, companyId);
  const vendorId = read ? await findVendor(c, companyId, read) : null;
  const account = await codingFor(c, companyId, vendorId);
  const poId = read ? await poByNumber(c, companyId, vendorId, read.poNumber) : null;
  const dup = await duplicateOf(c, companyId, id, vendorId, read?.invoiceNo ?? null, fileId);
  const notes = [
    ...(aiError ? [`AI did not read the file: ${aiError}`] : []),
    ...(read?.issues ?? []),
    ...(read && !vendorId && read.vendorName
      ? [`no vendor matches "${read.vendorName}": choose or create it`]
      : []),
    ...(dup ? [`possible duplicate: ${dup}`] : []),
  ];
  const ccyOk = read?.currency
    ? (await c.query('select 1 from ledger.currency where code = $1', [read.currency])).rowCount
    : 0;
  const status = dup ? 'duplicate' : 'review';
  await c.query(
    `update apinv.invoice set vendor_id = $2, vendor_name = $3, vendor_tax_id = $4, invoice_no = $5, invoice_date = $6,
       due_date = $7, currency = $8, subtotal = $9, tax = $10, total = $11, allocation_number = $12, po_id = $13,
       expense_account_id = $14, confidence = $15, ai_note = $16, status = $17 where id = $1`,
    [
      id,
      vendorId,
      read?.vendorName ?? null,
      read?.vendorTaxId ?? null,
      read?.invoiceNo ?? null,
      read?.invoiceDate ?? null,
      read?.dueDate ?? null,
      ccyOk ? read?.currency : fc,
      read?.subtotal ?? null,
      read?.tax ?? null,
      read?.total ?? null,
      read?.allocationNumber ?? null,
      poId,
      account,
      read ? read.confidence.toFixed(2) : null,
      notes.join('\n') || null,
      status,
    ],
  );
  await c.query(
    'update apinv.line set archived_at = now() where invoice_id = $1 and archived_at is null',
    [id],
  );
  const lines = read?.lines.length
    ? read.lines
    : read?.subtotal || read?.total
      ? [
          {
            description: read.vendorName ?? 'Invoice',
            qty: null,
            unitPrice: null,
            amount: (read.subtotal ??
              new Decimal(read.total as string).minus(read.tax ?? 0).toFixed()) as string,
          },
        ]
      : [];
  const taxCode = read?.tax && !new Decimal(read.tax).isZero() ? 'VAT' : 'ZERO';
  for (const l of lines)
    await c.query(
      `insert into apinv.line (company_id, created_by, invoice_id, description, qty, unit_price, amount, expense_account_id, tax_code)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [companyId, by, id, l.description, l.qty, l.unitPrice, l.amount, account, taxCode],
    );
  return { status };
}

/** Creates an invoice from an archived file and what the AI read from it. */
export async function captureInvoice(
  c: PoolClient,
  raw: z.input<typeof captureInput>,
  read: InvoiceRead | null,
  aiError: string | null,
  by: string,
): Promise<{ id: string; docNo: string; status: string }> {
  const x = captureInput.parse(raw);
  await asSystem(c);
  const f = await c.query('select 1 from spend.file where id = $1 and company_id = $2', [
    x.fileId,
    x.companyId,
  ]);
  if (!f.rowCount) throw new SpendError('file not found');
  const r = await c.query<{ id: string; doc_no: string }>(
    `insert into apinv.invoice (company_id, created_by, file_id, source, doc_no)
     values ($1, $2, $3, $4, '') returning id, doc_no`,
    [x.companyId, by, x.fileId, x.source],
  );
  const id = r.rows[0]?.id as string;
  const { status } = await applyRead(c, x.companyId, id, x.fileId, read, aiError, by);
  return { id, docNo: r.rows[0]?.doc_no as string, status };
}

/** Reads the invoice's file again (after a better scan, or a model change). */
export async function reapplyInvoice(
  c: PoolClient,
  raw: z.input<typeof idInput>,
  read: InvoiceRead | null,
  aiError: string | null,
  by: string,
) {
  const x = idInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{ status: string; file_id: string | null }>(
    'select status, file_id from apinv.invoice where id = $1 and company_id = $2 and archived_at is null for update',
    [x.id, x.companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new SpendError('invoice not found');
  if (!['review', 'duplicate'].includes(inv.status))
    throw new SpendError('only an invoice in review is read again');
  return { id: x.id, ...(await applyRead(c, x.companyId, x.id, inv.file_id, read, aiError, by)) };
}

export async function invoiceFile(c: PoolClient, companyId: string, id: string) {
  const r = await c.query<{ file_id: string | null }>(
    'select file_id from apinv.invoice where id = $1 and company_id = $2',
    [id, companyId],
  );
  return r.rows[0]?.file_id ?? null;
}

/** Ready for approval: a vendor, a number, a date, lines that add up, and no duplicate. */
async function checkInvoice(c: PoolClient, companyId: string, id: string) {
  const r = await c.query<{
    vendor_id: string | null;
    invoice_no: string | null;
    invoice_date: string | null;
    subtotal: string | null;
    total: string | null;
    file_id: string | null;
    lines: string | null;
    n: string;
  }>(
    `select vendor_id, invoice_no, invoice_date::text, subtotal::text, total::text, file_id,
            (select sum(amount)::text from apinv.line l where l.invoice_id = i.id and l.archived_at is null) as lines,
            (select count(*)::text from apinv.line l where l.invoice_id = i.id and l.archived_at is null) as n
       from apinv.invoice i where id = $1`,
    [id],
  );
  const inv = r.rows[0];
  if (!inv?.vendor_id) throw new SpendError('choose the vendor');
  if (!inv.invoice_no) throw new SpendError("enter the vendor's invoice number");
  if (!inv.invoice_date) throw new SpendError('enter the invoice date');
  if (!inv.total) throw new SpendError('enter the invoice total');
  if (inv.n === '0') throw new SpendError('add at least one line');
  if (inv.subtotal && !new Decimal(inv.lines ?? 0).equals(inv.subtotal))
    throw new SpendError(
      `the lines add up to ${new Decimal(inv.lines ?? 0).toFixed(2)}, not the ${new Decimal(inv.subtotal).toFixed(2)} before tax`,
    );
  const dup = await duplicateOf(c, companyId, id, inv.vendor_id, inv.invoice_no, inv.file_id);
  if (dup) throw new SpendError(`possible duplicate: ${dup}`);
}

/** Pairs the invoice lines with the PO lines received and not yet billed (for a 3-way match). */
export async function matchInvoicePo(c: PoolClient, raw: z.input<typeof idInput>) {
  const x = idInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{ status: string; po_id: string | null; vendor_id: string | null }>(
    'select status, po_id, vendor_id from apinv.invoice where id = $1 and company_id = $2 and archived_at is null for update',
    [x.id, x.companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new SpendError('invoice not found');
  if (inv.status !== 'review') throw new SpendError('only an invoice in review is matched');
  if (!inv.po_id) throw new SpendError('choose the purchase order first');
  const po = await c.query<{
    id: string;
    sku: string;
    name_he: string;
    name_en: string;
    open: string;
    unit_price: string;
    vendor_id: string;
  }>(
    `select l.id, i.sku, i.name_he, i.name_en, l.unit_price::text, p.vendor_id,
            (coalesce((select sum(qty) from purch.receipt_line rl where rl.po_line_id = l.id), 0)
             - coalesce((select sum(qty) from purch.match m where m.po_line_id = l.id), 0))::text as open
       from purch.po_line l join purch.po p on p.id = l.po_id join inv.item i on i.id = l.item_id
      where l.po_id = $1 order by l.line_no`,
    [inv.po_id],
  );
  if (po.rows[0] && inv.vendor_id && po.rows[0].vendor_id !== inv.vendor_id)
    throw new SpendError("the purchase order is another vendor's");
  const open = po.rows.filter((l) => new Decimal(l.open).greaterThan(0));
  if (!open.length)
    throw new SpendError('nothing on this purchase order is received and waiting to be billed');
  const lines = await c.query<{
    id: string;
    description: string;
    qty: string | null;
    unit_price: string | null;
    amount: string;
  }>(
    `select id, description, qty::text, unit_price::text, amount::text from apinv.line
      where invoice_id = $1 and archived_at is null order by created_at, id`,
    [x.id],
  );
  const used = new Set<string>();
  let matched = 0;
  for (const [i, l] of lines.rows.entries()) {
    const d = l.description.toLowerCase();
    const hit =
      open.find(
        (p) =>
          !used.has(p.id) &&
          [p.sku, p.name_he, p.name_en].some((s) => s && d.includes(s.toLowerCase())),
      ) ?? (lines.rows.length === open.length ? open[i] : undefined);
    if (!hit || used.has(hit.id)) continue;
    used.add(hit.id);
    const qty = l.qty ?? hit.open;
    const price = l.unit_price ?? new Decimal(l.amount).dividedBy(qty).toDecimalPlaces(6).toFixed();
    await c.query(
      'update apinv.line set po_line_id = $2, qty = $3, unit_price = $4 where id = $1',
      [l.id, hit.id, qty, price],
    );
    matched++;
  }
  if (!matched)
    throw new SpendError('no invoice line matches a received PO line (name the item on the line)');
  return { id: x.id, matched, lines: lines.rows.length };
}

export const postInput = z.object({
  companyId: z.uuid(),
  id: z.uuid(),
  postDate: z.iso.date().optional(),
  rate: rateIn.optional(),
});

/** Posts an approved invoice as an AP bill: 3-way matched when its lines are paired with PO lines. */
export async function postInvoice(c: PoolClient, raw: z.input<typeof postInput>, by: string) {
  const x = postInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{
    status: string;
    vendor_id: string;
    invoice_no: string;
    invoice_date: string;
    currency: string;
    tax: string | null;
    total: string;
    allocation_number: string | null;
    expense_account_id: string | null;
  }>(
    `select status, vendor_id, invoice_no, to_char(invoice_date, 'YYYY-MM-DD') as invoice_date, currency, tax::text,
            total::text, allocation_number, expense_account_id
       from apinv.invoice where id = $1 and company_id = $2 and archived_at is null for update`,
    [x.id, x.companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new SpendError('invoice not found');
  if (inv.status !== 'approved') throw new SpendError('only an approved invoice is posted');
  const lines = (
    await c.query<{
      description: string;
      qty: string | null;
      unit_price: string | null;
      amount: string;
      expense_account_id: string | null;
      tax_code: string | null;
      po_line_id: string | null;
    }>(
      `select description, qty::text, unit_price::text, amount::text, expense_account_id, tax_code, po_line_id
         from apinv.line where invoice_id = $1 and archived_at is null order by created_at, id`,
      [x.id],
    )
  ).rows;
  const taxCode = inv.tax && !new Decimal(inv.tax).isZero() ? 'VAT' : 'ZERO';
  const date = x.postDate ?? inv.invoice_date;
  const fallback = inv.expense_account_id ?? (await getSettings(c, x.companyId)).defaultAccountId;
  let billId: string;
  const matched = lines.filter((l) => l.po_line_id);
  if (matched.length && matched.length !== lines.length)
    throw new SpendError('match every line to the PO, or none of them');
  if (matched.length) {
    const po = await c.query<{ currency: string }>(
      'select p.currency from purch.po_line l join purch.po p on p.id = l.po_id where l.id = $1',
      [matched[0]?.po_line_id],
    );
    if (po.rows[0]?.currency !== inv.currency)
      throw new SpendError(
        `the invoice is in ${inv.currency} and the purchase order in ${po.rows[0]?.currency}`,
      );
    const m = await matchBill(
      c,
      {
        companyId: x.companyId,
        vendorId: inv.vendor_id,
        vendorInvoiceNo: inv.invoice_no,
        billDate: date,
        ...(x.rate ? { rate: x.rate } : {}),
        ...(inv.allocation_number ? { allocationNumber: inv.allocation_number } : {}),
        taxCode,
        operationKey: `apinv:${x.id}`,
        matches: matched.map((l) => ({
          poLineId: l.po_line_id as string,
          qty: l.qty as string,
          unitPrice: l.unit_price as string,
        })),
      },
      by,
    );
    billId = m.billId;
  } else {
    const b = await recordBill(
      c,
      {
        companyId: x.companyId,
        vendorId: inv.vendor_id,
        vendorInvoiceNo: inv.invoice_no,
        billDate: date,
        currency: inv.currency,
        ...(x.rate ? { rate: x.rate } : {}),
        ...(inv.allocation_number ? { allocationNumber: inv.allocation_number } : {}),
        operationKey: `apinv:${x.id}`,
        lines: lines.map((l) => {
          const accountId = l.expense_account_id ?? fallback;
          if (!accountId) throw new SpendError(`choose an expense account for "${l.description}"`);
          return {
            description: l.description,
            expenseAccountId: accountId,
            amount: l.amount,
            taxCode: l.tax_code ?? taxCode,
          };
        }),
      },
      by,
    );
    billId = b.id;
  }
  // The books must owe what the vendor billed: a tax rounding gap of a few cents is the most allowed.
  const bill = await c.query<{ total: string }>('select total::text from ap.bill where id = $1', [
    billId,
  ]);
  const gap = new Decimal(bill.rows[0]?.total ?? 0).minus(inv.total).abs();
  if (gap.greaterThan(new Decimal('0.05').times(Math.max(1, lines.length))))
    throw new SpendError(
      `the bill would total ${new Decimal(bill.rows[0]?.total ?? 0).toFixed(2)}, not the invoice's ${new Decimal(inv.total).toFixed(2)}: check the lines and tax codes`,
    );
  await c.query(`update apinv.invoice set status = 'posted', bill_id = $2 where id = $1`, [
    x.id,
    billId,
  ]);
  return { id: x.id, billId };
}

export const payInput = z.object({
  companyId: z.uuid(),
  id: z.uuid(),
  paymentDate: z.iso.date().optional(),
  /** The bank account (a ledger account); default: the company's bank account in the bill's currency. */
  bankAccountId: z.uuid().optional(),
  rate: rateIn.optional(),
});

async function payBill(
  c: PoolClient,
  companyId: string,
  billId: string,
  x: z.infer<typeof payInput>,
  key: string,
  by: string,
) {
  const b = await c.query<{ vendor_id: string; currency: string; total: string; paid: string }>(
    `select vendor_id, currency, total::text,
            coalesce((select sum(amount) from ap.allocation a where a.bill_id = b.id), 0)::text as paid
       from ap.bill b where id = $1 and company_id = $2`,
    [billId, companyId],
  );
  const bill = b.rows[0];
  if (!bill) throw new SpendError('bill not found');
  const open = new Decimal(bill.total).minus(bill.paid);
  if (!open.greaterThan(0)) return null;
  const bank =
    x.bankAccountId ??
    (
      await c.query<{ id: string }>(
        `select id from ledger.account where company_id = $1 and type = 'asset' and currency = $2
           and active and not is_control order by code limit 1`,
        [companyId, bill.currency],
      )
    ).rows[0]?.id;
  if (!bank) throw new SpendError(`no bank account in ${bill.currency}: choose one`);
  return payBills(
    c,
    {
      companyId,
      vendorId: bill.vendor_id,
      paymentDate: x.paymentDate ?? new Date().toISOString().slice(0, 10),
      currency: bill.currency,
      ...(x.rate ? { rate: x.rate } : {}),
      bankAccountId: bank,
      operationKey: key,
      allocations: [{ billId, amount: open.toFixed() }],
    },
    by,
  );
}

/** Records the payment of a posted invoice (the bank transfer itself runs through Engini). */
export async function payInvoice(c: PoolClient, raw: z.input<typeof payInput>, by: string) {
  const x = payInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{ status: string; bill_id: string | null }>(
    'select status, bill_id from apinv.invoice where id = $1 and company_id = $2 and archived_at is null for update',
    [x.id, x.companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new SpendError('invoice not found');
  if (inv.status !== 'posted' || !inv.bill_id)
    throw new SpendError('only a posted invoice is paid');
  const p = await payBill(c, x.companyId, inv.bill_id, x, `apinv.pay:${x.id}`, by);
  await c.query(`update apinv.invoice set status = 'paid' where id = $1`, [x.id]);
  return { id: x.id, paymentId: (p as { id?: string } | null)?.id ?? null };
}

// ------------------------------------------------------------------ Expense

export interface ReceiptRead {
  merchant: string | null;
  date: string | null;
  total: string | null;
  tax: string | null;
  currency: string | null;
  category: string | null;
  confidence: number;
  issues: string[];
}

export const scanInput = z.object({
  companyId: z.uuid(),
  fileId: z.uuid(),
  /** Whose expense: default, the employee with the signed-in person's email. */
  employeeId: z.uuid().optional(),
  reportId: z.uuid().optional(),
  payment: z.enum(['personal', 'company_card']).default('personal'),
});

export async function employeeOf(c: PoolClient, companyId: string, userId: string) {
  const r = await c.query<{ id: string }>(
    `select e.id from hr.employee e join core.app_user u on lower(u.email::text) = lower(e.email)
      where e.company_id = $1 and u.id = $2 limit 1`,
    [companyId, userId],
  );
  return r.rows[0]?.id ?? null;
}

export async function categoryNames(c: PoolClient, companyId: string) {
  const r = await c.query<{ id: string; name: string }>(
    'select id, name from exp.category where company_id = $1 and archived_at is null order by name',
    [companyId],
  );
  return r.rows;
}

/** Policy for one expense: the category's limit and receipt rule. Empty when within policy. */
async function policyOf(c: PoolClient, expenseId: string): Promise<string | null> {
  const r = await c.query<{
    amount: string;
    file_id: string | null;
    max_amount: string | null;
    receipt_over: string | null;
    distance_km: string | null;
  }>(
    `select e.amount::text, e.file_id, k.max_amount::text, k.receipt_over::text, e.distance_km::text
       from exp.expense e left join exp.category k on k.id = e.category_id where e.id = $1`,
    [expenseId],
  );
  const e = r.rows[0];
  if (!e) return null;
  const notes: string[] = [];
  if (e.max_amount && new Decimal(e.amount).greaterThan(e.max_amount))
    notes.push(`over the ${new Decimal(e.max_amount).toFixed(2)} limit`);
  if (
    !e.file_id &&
    !e.distance_km &&
    e.receipt_over &&
    new Decimal(e.amount).greaterThan(e.receipt_over)
  )
    notes.push('receipt missing');
  return notes.join('; ') || null;
}

/** An expense goes only onto an open report of the same employee, in the report's currency. */
async function openReport(
  c: PoolClient,
  companyId: string,
  reportId: string | undefined,
  employeeId: string,
  currency: string,
) {
  if (!reportId) return;
  const r = await c.query<{ status: string; employee_id: string; currency: string | null }>(
    'select status, employee_id, currency from exp.report where id = $1 and company_id = $2 and archived_at is null for update',
    [reportId, companyId],
  );
  const rep = r.rows[0];
  if (!rep) throw new SpendError('expense report not found');
  if (!['draft', 'rejected'].includes(rep.status))
    throw new SpendError(`the report is ${rep.status}: add the expense to an open report`);
  if (rep.employee_id !== employeeId) throw new SpendError("the report is another employee's");
  const ccy = rep.currency ?? (await functional(c, companyId));
  if (ccy !== currency)
    throw new SpendError(`the report is in ${ccy} and the expense in ${currency}`);
}

/** Creates an expense from a receipt and what the AI read; a matching card line is merged into it. */
export async function scanReceipt(
  c: PoolClient,
  raw: z.input<typeof scanInput>,
  read: ReceiptRead | null,
  aiError: string | null,
  by: string,
): Promise<{ id: string; merged: boolean; policy: string | null }> {
  const x = scanInput.parse(raw);
  await asSystem(c);
  const employeeId = x.employeeId ?? (await employeeOf(c, x.companyId, by));
  if (!employeeId) throw new SpendError('choose the employee (no employee has your email in HR)');
  const fc = await functional(c, x.companyId);
  const cats = await categoryNames(c, x.companyId);
  const category = cats.find((k) => k.name === read?.category)?.id ?? null;
  const ccyOk = read?.currency
    ? (await c.query('select 1 from ledger.currency where code = $1', [read.currency])).rowCount
    : 0;
  const currency = ccyOk ? (read?.currency as string) : fc;
  const total = read?.total && new Decimal(read.total).greaterThan(0) ? read.total : null;
  // Tax is kept only when it is a real part of the total.
  const tax =
    read?.tax && total && new Decimal(read.tax).gte(0) && new Decimal(read.tax).lte(total)
      ? read.tax
      : null;
  // A company-card line from the card feed (via Engini) with the same amount within 3 days: attach.
  if (total && read?.date) {
    const card = await c.query<{ id: string }>(
      `select id from exp.expense where company_id = $1 and employee_id = $2 and source = 'card' and file_id is null
         and archived_at is null and amount = $3 and abs(spent_on - $4::date) <= 3
         and (report_id is null or report_id in (select id from exp.report where status in ('draft', 'rejected')))
       order by abs(spent_on - $4::date) limit 1`,
      [x.companyId, employeeId, total, read.date],
    );
    if (card.rows[0]) {
      await c.query(
        'update exp.expense set file_id = $2, tax = coalesce(tax, $3), category_id = coalesce(category_id, $4) where id = $1',
        [card.rows[0].id, x.fileId, tax, category],
      );
      const policy = await policyOf(c, card.rows[0].id);
      await c.query('update exp.expense set policy_note = $2 where id = $1', [
        card.rows[0].id,
        policy,
      ]);
      return { id: card.rows[0].id, merged: true, policy };
    }
  }
  const notes = [
    ...(aiError ? [`AI did not read the receipt: ${aiError}`] : []),
    ...(read?.issues ?? []),
    ...(read?.tax && !tax ? [`the tax read (${read.tax}) does not fit the total: left empty`] : []),
  ];
  await openReport(c, x.companyId, x.reportId, employeeId, currency);
  const e = await c.query<{ id: string }>(
    `insert into exp.expense (company_id, created_by, report_id, employee_id, merchant, spent_on, amount, tax, currency,
       category_id, payment, file_id, source, description)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'scan', $13) returning id`,
    [
      x.companyId,
      by,
      x.reportId ?? null,
      employeeId,
      read?.merchant ?? '?',
      read?.date ?? new Date().toISOString().slice(0, 10),
      total ?? '0.01',
      tax,
      currency,
      category,
      x.payment,
      x.fileId,
      notes.join('\n') || null,
    ],
  );
  const id = e.rows[0]?.id as string;
  const policy = await policyOf(c, id);
  await c.query('update exp.expense set policy_note = $2 where id = $1', [id, policy]);
  return { id, merged: false, policy };
}

export const mileageInput = z.object({
  companyId: z.uuid(),
  employeeId: z.uuid().optional(),
  reportId: z.uuid().optional(),
  date: z.iso.date(),
  km: dec,
  route: z.string().trim().min(1).max(200),
});

/** A car trip at the company's rate per km. */
export async function addMileage(c: PoolClient, raw: z.input<typeof mileageInput>, by: string) {
  const x = mileageInput.parse(raw);
  await asSystem(c);
  const employeeId = x.employeeId ?? (await employeeOf(c, x.companyId, by));
  if (!employeeId) throw new SpendError('choose the employee (no employee has your email in HR)');
  const s = await getSettings(c, x.companyId);
  const rate = new Decimal(s.mileageRate);
  if (!rate.greaterThan(0)) throw new SpendError('set the mileage rate first (Expenses settings)');
  const amount = rate.times(x.km).toDecimalPlaces(2);
  if (!amount.greaterThan(0)) throw new SpendError('the distance is too short');
  const fc = await functional(c, x.companyId);
  await openReport(c, x.companyId, x.reportId, employeeId, fc);
  const cat = await c.query<{ id: string }>(
    `select k.id from exp.category k join ledger.account a on a.id = k.account_id
      where k.company_id = $1 and k.archived_at is null and a.code = '6240' order by k.created_at limit 1`,
    [x.companyId],
  );
  const e = await c.query<{ id: string }>(
    `insert into exp.expense (company_id, created_by, report_id, employee_id, merchant, spent_on, amount, currency,
       category_id, distance_km, description)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
    [
      x.companyId,
      by,
      x.reportId ?? null,
      employeeId,
      x.route,
      x.date,
      amount.toFixed(),
      fc,
      cat.rows[0]?.id ?? null,
      x.km,
      `${x.km} km × ${rate.toFixed()}`,
    ],
  );
  return { id: e.rows[0]?.id as string, amount: amount.toFixed() };
}

/** Before approval: the report has expenses in its own currency; each one's policy is noted. */
async function checkReport(c: PoolClient, companyId: string, id: string) {
  const fc = await functional(c, companyId);
  const r = await c.query<{ currency: string | null; employee_id: string }>(
    'select currency, employee_id from exp.report where id = $1',
    [id],
  );
  const rep = r.rows[0];
  const ccy = rep?.currency ?? fc;
  const items = await c.query<{
    id: string;
    merchant: string;
    currency: string | null;
    employee_id: string;
  }>(
    'select id, merchant, currency, employee_id from exp.expense where report_id = $1 and archived_at is null',
    [id],
  );
  if (!items.rows.length) throw new SpendError('add at least one expense to the report');
  for (const e of items.rows) {
    if ((e.currency ?? ccy) !== ccy)
      throw new SpendError(
        `"${e.merchant}" is in ${e.currency}; this report is in ${ccy}: move it to a ${e.currency} report`,
      );
    if (e.employee_id !== rep?.employee_id)
      throw new SpendError(`"${e.merchant}" belongs to another employee`);
    await c.query('update exp.expense set policy_note = $2 where id = $1', [
      e.id,
      await policyOf(c, e.id),
    ]);
  }
}

async function employeeVendor(
  c: PoolClient,
  companyId: string,
  employeeId: string,
  currency: string,
) {
  const r = await c.query<{ vendor_id: string }>(
    'select vendor_id from exp.employee_vendor where company_id = $1 and employee_id = $2',
    [companyId, employeeId],
  );
  if (r.rows[0]) return r.rows[0].vendor_id;
  const e = await c.query<{ full_name: string; employee_no: string | null }>(
    'select full_name, employee_no from hr.employee where id = $1 and company_id = $2',
    [employeeId, companyId],
  );
  const emp = e.rows[0];
  if (!emp) throw new SpendError('employee not found');
  const vendorId = await createVendor(c, {
    companyId,
    code: `EMP-${(emp.employee_no ?? employeeId.slice(0, 8)).slice(0, 30)}`,
    nameHe: emp.full_name,
    nameEn: emp.full_name,
    currency,
    termsDays: 0,
    withholdingStatus: 'exempt',
  });
  await c.query(
    'insert into exp.employee_vendor (company_id, employee_id, vendor_id) values ($1, $2, $3)',
    [companyId, employeeId, vendorId],
  );
  return vendorId;
}

/** Posts an approved report: a bill to the employee (personal spend) and one to the card vendor. */
export async function postReport(c: PoolClient, raw: z.input<typeof postInput>, by: string) {
  const x = postInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{
    status: string;
    doc_no: string;
    employee_id: string;
    currency: string | null;
  }>(
    'select status, doc_no, employee_id, currency from exp.report where id = $1 and company_id = $2 and archived_at is null for update',
    [x.id, x.companyId],
  );
  const rep = r.rows[0];
  if (!rep) throw new SpendError('expense report not found');
  if (rep.status !== 'approved') throw new SpendError('only an approved report is posted');
  const currency = rep.currency ?? (await functional(c, x.companyId));
  const s = await getSettings(c, x.companyId);
  const items = (
    await c.query<{
      merchant: string;
      spent_on: string;
      amount: string;
      tax: string | null;
      payment: string;
      account_id: string | null;
      tax_code: string | null;
    }>(
      `select e.merchant, to_char(e.spent_on, 'YYYY-MM-DD') as spent_on, e.amount::text, e.tax::text, e.payment,
              k.account_id, k.tax_code
         from exp.expense e left join exp.category k on k.id = e.category_id
        where e.report_id = $1 and e.archived_at is null order by e.spent_on, e.created_at`,
      [x.id],
    )
  ).rows;
  const date = x.postDate ?? new Date().toISOString().slice(0, 10);
  // Input VAT only as printed on a receipt in the company's own currency; a foreign receipt or one
  // with no tax goes in whole, with no VAT added on top.
  const foreign = currency !== (await functional(c, x.companyId));
  const lines = (list: typeof items) =>
    list.map((e) => {
      const accountId = e.account_id ?? s.defaultAccountId;
      if (!accountId) throw new SpendError(`choose a category for "${e.merchant}"`);
      const tax = foreign ? new Decimal(0) : new Decimal(e.tax ?? 0);
      return {
        description: `${e.merchant} ${e.spent_on}`.slice(0, 500),
        expenseAccountId: accountId,
        amount: new Decimal(e.amount).minus(tax).toFixed(),
        taxCode: tax.isZero() ? 'ZERO' : (e.tax_code ?? 'VAT'),
      };
    });
  /** The bill must total what was spent (a tax rounding gap of a few cents at most). */
  const sameTotal = async (billId: string, list: typeof items) => {
    const b = await c.query<{ total: string }>('select total::text from ap.bill where id = $1', [
      billId,
    ]);
    const spent = list.reduce((t, e) => t.plus(e.amount), new Decimal(0));
    const got = new Decimal(b.rows[0]?.total ?? 0);
    if (got.minus(spent).abs().greaterThan(new Decimal('0.05').times(list.length)))
      throw new SpendError(
        `the bill would total ${got.toFixed(2)}, not the ${spent.toFixed(2)} spent: check the tax on the receipts and the categories' tax codes`,
      );
  };
  const personal = items.filter((e) => e.payment === 'personal');
  const card = items.filter((e) => e.payment === 'company_card');
  let billId: string | null = null;
  let cardBillId: string | null = null;
  if (personal.length) {
    const vendorId = await employeeVendor(c, x.companyId, rep.employee_id, currency);
    billId = (
      await recordBill(
        c,
        {
          companyId: x.companyId,
          vendorId,
          vendorInvoiceNo: rep.doc_no,
          billDate: date,
          currency,
          ...(x.rate ? { rate: x.rate } : {}),
          operationKey: `exp:${x.id}`,
          lines: lines(personal),
        },
        by,
      )
    ).id;
  }
  if (card.length) {
    if (!s.cardVendorId)
      throw new SpendError('set the company card vendor first (Expenses settings)');
    cardBillId = (
      await recordBill(
        c,
        {
          companyId: x.companyId,
          vendorId: s.cardVendorId,
          vendorInvoiceNo: `${rep.doc_no}-CARD`,
          billDate: date,
          currency,
          ...(x.rate ? { rate: x.rate } : {}),
          operationKey: `exp.card:${x.id}`,
          lines: lines(card),
        },
        by,
      )
    ).id;
  }
  if (billId) await sameTotal(billId, personal);
  if (cardBillId) await sameTotal(cardBillId, card);
  // Only company-card spend: nothing to reimburse, so the report is done.
  const status = billId ? 'posted' : 'reimbursed';
  await c.query(
    'update exp.report set status = $2, bill_id = $3, card_bill_id = $4 where id = $1',
    [x.id, status, billId, cardBillId],
  );
  return { id: x.id, billId, cardBillId, status };
}

/** Records the reimbursement of a posted report to the employee (the transfer runs through Engini). */
export async function reimburse(c: PoolClient, raw: z.input<typeof payInput>, by: string) {
  const x = payInput.parse(raw);
  await asSystem(c);
  const r = await c.query<{ status: string; bill_id: string | null }>(
    'select status, bill_id from exp.report where id = $1 and company_id = $2 and archived_at is null for update',
    [x.id, x.companyId],
  );
  const rep = r.rows[0];
  if (!rep) throw new SpendError('expense report not found');
  if (rep.status !== 'posted' || !rep.bill_id)
    throw new SpendError('only a posted report is reimbursed');
  await payBill(c, x.companyId, rep.bill_id, x, `exp.pay:${x.id}`, by);
  await c.query(`update exp.report set status = 'reimbursed' where id = $1`, [x.id]);
  return { id: x.id, status: 'reimbursed' };
}

/** Card lines from a card feed (through Engini): one expense each, matched to receipts later. */
export const cardLinesInput = z.object({
  companyId: z.uuid(),
  employeeId: z.uuid(),
  lines: z
    .array(
      z.object({
        merchant: z.string().trim().min(1).max(200),
        date: z.iso.date(),
        amount: dec,
        currency: ccy.optional(),
        reference: z.string().trim().min(1).max(100),
      }),
    )
    .min(1)
    .max(500),
});

export async function importCardLines(
  c: PoolClient,
  raw: z.input<typeof cardLinesInput>,
  by: string,
) {
  const x = cardLinesInput.parse(raw);
  await asSystem(c);
  const fc = await functional(c, x.companyId);
  let created = 0;
  for (const l of x.lines) {
    // The card's own reference makes the import safe to repeat.
    const seen = await c.query(
      "select 1 from exp.expense where company_id = $1 and source = 'card' and description = $2",
      [x.companyId, `card:${l.reference}`],
    );
    if (seen.rowCount) continue;
    await c.query(
      `insert into exp.expense (company_id, created_by, employee_id, merchant, spent_on, amount, currency, payment, source, description)
       values ($1, $2, $3, $4, $5, $6, $7, 'company_card', 'card', $8)`,
      [
        x.companyId,
        by,
        x.employeeId,
        l.merchant,
        l.date,
        l.amount,
        l.currency ?? fc,
        `card:${l.reference}`,
      ],
    );
    created++;
  }
  return { created, skipped: x.lines.length - created };
}
