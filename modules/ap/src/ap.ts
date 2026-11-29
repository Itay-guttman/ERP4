import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@erp4/kernel';
import { openingAccount, post, PostingError, roundTo } from '@erp4/ledger';

/**
 * Accounts payable (spec 6). Built on the patterns hardened in AR review: own gapless numbering,
 * per-bill aggregation with ordered locks, closing settlement shares, dated allocations, and
 * document-level idempotency by operation key.
 */

export class ApError extends Error {}

const money = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const rateIn = z.string().regex(/^\d{1,10}(\.\d{1,10})?$/);
const ccy = z.string().regex(/^[A-Z]{3}$/);

async function minorUnits(c: PoolClient, code: string): Promise<number> {
  const r = await c.query<{ minor_units: number }>(
    'select minor_units from ledger.currency where code = $1',
    [code],
  );
  if (r.rows[0] === undefined) throw new ApError(`unknown currency ${code}`);
  return r.rows[0].minor_units;
}

async function functional(c: PoolClient, companyId: string): Promise<string> {
  const r = await c.query<{ functional_currency: string }>(
    'select functional_currency from ledger.company_settings where company_id = $1',
    [companyId],
  );
  const fc = r.rows[0]?.functional_currency;
  if (!fc) throw new ApError('company has no ledger settings');
  return fc;
}

async function nextDocNo(c: PoolClient, companyId: string, series: string): Promise<number> {
  await c.query(
    'insert into ap.doc_series (company_id, series, next_no) values ($1, $2, 1) on conflict do nothing',
    [companyId, series],
  );
  const r = await c.query<{ n: string }>(
    'update ap.doc_series set next_no = next_no + 1 where company_id = $1 and series = $2 returning next_no - 1 as n',
    [companyId, series],
  );
  return Number(r.rows[0]?.n);
}

interface Settings {
  ap_account_id: string;
  ap_foreign_account_id: string;
  input_vat_account_id: string;
  nondeductible_vat_account_id: string;
  withholding_account_id: string;
}
async function settings(c: PoolClient, companyId: string): Promise<Settings> {
  const r = await c.query<Settings>('select * from ap.settings where company_id = $1', [companyId]);
  if (!r.rows[0]) throw new ApError('AP is not set up for this company');
  return r.rows[0];
}

export async function setupAp(
  c: PoolClient,
  companyId: string,
  a: {
    ap: string;
    apForeign: string;
    inputVat: string;
    nondeductibleVat: string;
    withholding: string;
  },
): Promise<void> {
  await c.query(
    `insert into ap.settings (company_id, ap_account_id, ap_foreign_account_id, input_vat_account_id, nondeductible_vat_account_id, withholding_account_id)
     values ($1,$2,$3,$4,$5,$6) on conflict (company_id) do nothing`,
    [companyId, a.ap, a.apForeign, a.inputVat, a.nondeductibleVat, a.withholding],
  );
}

export const vendorInput = z.object({
  companyId: z.uuid(),
  code: z.string().min(1).max(40),
  nameHe: z.string().min(1).max(200),
  nameEn: z.string().min(1).max(200),
  vatId: z.string().max(20).optional(),
  currency: ccy,
  termsDays: z.number().int().min(0).max(365).default(30),
  /** Required: every vendor must say whether tax is withheld (spec 8.1). */
  withholdingStatus: z.enum(['exempt', 'certificate', 'subject']),
  withholdingRate: z
    .string()
    .regex(/^\d{1,2}(\.\d{1,4})?$/)
    .optional(),
  withholdingValidUntil: z.iso.date().optional(),
});

export async function createVendor(
  c: PoolClient,
  raw: z.input<typeof vendorInput>,
): Promise<string> {
  const x = vendorInput.parse(raw);
  const r = await c.query<{ id: string }>(
    `insert into ap.vendor (company_id, code, name_he, name_en, vat_id, currency, terms_days, withholding_rate, withholding_valid_until, withholding_status)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      x.companyId,
      x.code,
      x.nameHe,
      x.nameEn,
      x.vatId ?? null,
      x.currency,
      x.termsDays,
      x.withholdingRate ?? null,
      x.withholdingValidUntil ?? null,
      x.withholdingStatus,
    ],
  );
  return r.rows[0]?.id as string;
}

/** Allocation-number threshold (before VAT) in force on a date, from dated configuration. */
export async function allocationThreshold(c: PoolClient, date: string): Promise<Decimal | null> {
  const r = await c.query<{ amount: string }>(
    'select amount from tax.allocation_threshold where valid_from <= $1::date order by valid_from desc limit 1',
    [date],
  );
  return r.rows[0] ? new Decimal(r.rows[0].amount) : null;
}

async function inputTaxRate(
  c: PoolClient,
  companyId: string,
  code: string,
  date: string,
): Promise<string> {
  const r = await c.query<{ rate: string; kind: string }>(
    `select rate, kind from tax.tax_code where company_id = $1 and code = $2 and valid_from <= $3::date
       and (valid_to is null or valid_to >= $3::date) order by valid_from desc limit 1`,
    [companyId, code, date],
  );
  const row = r.rows[0];
  if (!row) throw new ApError(`no tax code ${code} valid on ${date}`);
  return new Decimal(row.rate).toFixed();
}

export const billInput = z.object({
  companyId: z.uuid(),
  vendorId: z.uuid(),
  vendorInvoiceNo: z.string().min(1).max(60),
  billDate: z.iso.date(),
  currency: ccy,
  rate: rateIn.optional(),
  allocationNumber: z
    .string()
    .regex(/^\d{9,30}$/)
    .optional(),
  operationKey: z.string().min(1).max(200),
  lines: z
    .array(
      z.object({
        description: z.string().min(1).max(500),
        expenseAccountId: z.uuid(),
        amount: money,
        taxCode: z.string().min(1).max(20),
      }),
    )
    .min(1)
    .max(500),
});

/**
 * Records a vendor bill: Dr expense/inventory, Dr input VAT (or non-deductible VAT when an
 * allocation number is required but missing, spec 8.1), Cr AP. Retrying the same operation key
 * returns the original bill.
 */
export async function recordBill(
  c: PoolClient,
  raw: z.input<typeof billInput>,
  by: string,
): Promise<{ id: string; docNo: number; vatDeductible: boolean; replayed: boolean }> {
  const x = billInput.parse(raw);
  await c.query("select pg_advisory_xact_lock(hashtext('ap.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const requestHash = createHash('sha256').update(canonicalJson(x)).digest('hex');
  const prior = await c.query<{
    id: string;
    doc_no: string;
    vat_deductible: boolean;
    request_hash: string;
  }>(
    'select id, doc_no, vat_deductible, request_hash from ap.bill where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0] && prior.rows[0].request_hash !== requestHash) {
    throw new ApError('operation key reused with a different bill');
  }
  const dup = await c.query(
    'select 1 from ap.bill where company_id = $1 and vendor_id = $2 and vendor_invoice_no = $3',
    [x.companyId, x.vendorId, x.vendorInvoiceNo],
  );
  if (!prior.rows[0] && dup.rowCount) throw new ApError('this vendor invoice is already recorded');
  if (prior.rows[0])
    return {
      id: prior.rows[0].id,
      docNo: Number(prior.rows[0].doc_no),
      vatDeductible: prior.rows[0].vat_deductible,
      replayed: true,
    };

  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const vendor = await c.query<{ terms_days: number }>(
    'select terms_days from ap.vendor where id = $1',
    [x.vendorId],
  );
  if (!vendor.rows[0]) throw new ApError('vendor not found');
  if (x.currency !== fc && !x.rate)
    throw new ApError(`an exchange rate is required for ${x.currency}`);
  const rate = x.currency === fc ? '1' : (x.rate as string);
  const m = await minorUnits(c, x.currency);
  const fm = await minorUnits(c, fc);

  let subtotal = new Decimal(0);
  let vat = new Decimal(0);
  const lines = [];
  for (const [i, l] of x.lines.entries()) {
    const tr = await inputTaxRate(c, x.companyId, l.taxCode, x.billDate);
    const amount = new Decimal(l.amount);
    if (!roundTo(amount, m).equals(amount))
      throw new ApError(`line ${i + 1}: ${x.currency} has ${m} decimal places`);
    const lineVat = roundTo(amount.times(tr).dividedBy(100), m);
    subtotal = subtotal.plus(amount);
    vat = vat.plus(lineVat);
    lines.push({ ...l, lineNo: i + 1, taxRate: tr, amount, lineVat });
  }
  const total = subtotal.plus(vat);

  // Input VAT is deductible only with an allocation number when the bill is above the threshold.
  const threshold = await allocationThreshold(c, x.billDate);
  const netFunc = roundTo(subtotal.times(rate), fm);
  const needsNumber = !vat.isZero() && threshold !== null && netFunc.greaterThan(threshold);
  const vatDeductible = !needsNumber || Boolean(x.allocationNumber);

  const rateObj =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.billDate };
  const apAccount = x.currency === fc ? s.ap_account_id : s.ap_foreign_account_id;
  const glLines: Parameters<typeof post>[1]['lines'] = lines.map((l) => ({
    accountId: l.expenseAccountId,
    side: 'debit' as const,
    amount: l.amount.toFixed(),
    currency: x.currency,
    rate: rateObj,
  }));
  if (!vat.isZero())
    glLines.push({
      accountId: vatDeductible ? s.input_vat_account_id : s.nondeductible_vat_account_id,
      side: 'debit',
      amount: vat.toFixed(),
      currency: x.currency,
      rate: rateObj,
      taxCode: 'VAT',
    });
  glLines.push({
    accountId: apAccount,
    side: 'credit',
    amount: total.toFixed(),
    currency: x.currency,
    rate: rateObj,
    partner: { type: 'vendor', id: x.vendorId },
  });

  const docNo = await nextDocNo(c, x.companyId, 'ap.bill');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `ap.bill:${x.operationKey}`,
      accountingDate: x.billDate,
      source: { module: 'ap', docType: 'vendor_bill', docId: `${x.vendorId}:${x.vendorInvoiceNo}` },
      memo: `Vendor bill ${x.vendorInvoiceNo}`,
      lines: glLines,
    },
    by,
  );
  const totalFunc = await c.query<{ s: string }>(
    'select sum(credit_func) as s from ledger.journal_line where entry_id = $1 and account_id = $2',
    [entry.id, apAccount],
  );
  const due = new Date(`${x.billDate}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + vendor.rows[0].terms_days);
  const b = await c.query<{ id: string }>(
    `insert into ap.bill (company_id, doc_no, vendor_id, vendor_invoice_no, bill_date, due_date, currency, rate, subtotal, vat_amount,
       total, total_func, allocation_number, vat_deductible, operation_key, journal_entry_id, created_by, request_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) returning id`,
    [
      x.companyId,
      docNo,
      x.vendorId,
      x.vendorInvoiceNo,
      x.billDate,
      due.toISOString().slice(0, 10),
      x.currency,
      rate,
      subtotal.toFixed(),
      vat.toFixed(),
      total.toFixed(),
      new Decimal(totalFunc.rows[0]?.s ?? 0).toFixed(),
      x.allocationNumber ?? null,
      vatDeductible,
      x.operationKey,
      entry.id,
      by,
      requestHash,
    ],
  );
  const id = b.rows[0]?.id as string;
  for (const l of lines) {
    await c.query(
      `insert into ap.bill_line (bill_id, company_id, line_no, description, expense_account_id, amount, tax_code, tax_rate, line_vat)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        x.companyId,
        l.lineNo,
        l.description,
        l.expenseAccountId,
        l.amount.toFixed(),
        l.taxCode,
        l.taxRate,
        l.lineVat.toFixed(),
      ],
    );
  }
  return { id, docNo, vatDeductible, replayed: false };
}

export const paymentInput = z.object({
  companyId: z.uuid(),
  vendorId: z.uuid(),
  paymentDate: z.iso.date(),
  currency: ccy,
  rate: rateIn.optional(),
  bankAccountId: z.uuid(),
  operationKey: z.string().min(1).max(200),
  /** Required to apply a withholding default that is still [VERIFY] (IL-Q4). */
  confirmUnverifiedWithholding: z.boolean().default(false),
  allocations: z
    .array(z.object({ billId: z.uuid(), amount: money }))
    .min(1)
    .max(200),
});

type WithholdingSource = 'none' | 'certificate' | 'default' | 'default_unverified';

/** Which withholding rate applies to a vendor on a date, and why (spec 8.1). */
async function withholdingFor(
  c: PoolClient,
  companyId: string,
  vendorId: string,
  date: string,
  confirmUnverified: boolean,
): Promise<{ rate: string; source: WithholdingSource }> {
  const v = await c.query<{
    withholding_status: string;
    withholding_rate: string | null;
    withholding_valid_until: string | null;
  }>(
    "select withholding_status, withholding_rate, to_char(withholding_valid_until, 'YYYY-MM-DD') as withholding_valid_until from ap.vendor where id = $1",
    [vendorId],
  );
  const w = v.rows[0];
  if (!w) throw new ApError('vendor not found');
  if (w.withholding_status === 'exempt') return { rate: '0', source: 'none' };
  if (
    w.withholding_rate !== null &&
    w.withholding_valid_until &&
    w.withholding_valid_until >= date
  ) {
    return { rate: new Decimal(w.withholding_rate).toFixed(), source: 'certificate' };
  }
  if (w.withholding_status === 'certificate') {
    throw new ApError('the vendor withholding certificate is missing or expired');
  }
  const co = await c.query<{ country: string }>('select country from core.company where id = $1', [
    companyId,
  ]);
  const d = await c.query<{ rate: string; verified: boolean }>(
    'select rate, verified from tax.withholding_default where country = $1 and valid_from <= $2::date order by valid_from desc limit 1',
    [co.rows[0]?.country ?? '', date],
  );
  const def = d.rows[0];
  if (!def) throw new ApError('no withholding default is configured for this country');
  if (!def.verified && !confirmUnverified) {
    throw new ApError(
      'the withholding default is not verified yet (IL-Q4): confirm it explicitly or record a certificate',
    );
  }
  return {
    rate: new Decimal(def.rate).toFixed(),
    source: def.verified ? 'default' : 'default_unverified',
  };
}

async function billSettlement(c: PoolClient, billId: string) {
  const r = await c.query<{
    total: string;
    total_func: string;
    vat_amount: string;
    currency: string;
    rate: string;
    vendor_id: string;
    bill_date: string;
  }>(
    "select total, total_func, vat_amount, currency, rate, vendor_id, to_char(bill_date, 'YYYY-MM-DD') as bill_date from ap.bill where id = $1",
    [billId],
  );
  const bill = r.rows[0];
  if (!bill) throw new ApError('bill not found');
  // Bills are insert-only for the runtime role: serialize settlement with an advisory lock.
  await c.query("select pg_advisory_xact_lock(hashtext('ap.bill:' || $1))", [billId]);
  const a = await c.query<{ s: string | null; f: string | null; v: string | null }>(
    'select sum(amount) as s, sum(amount_func_at_bill) as f, sum(vat_share) as v from ap.allocation where bill_id = $1',
    [billId],
  );
  return {
    open: new Decimal(bill.total).minus(a.rows[0]?.s ?? 0),
    funcOpen: new Decimal(bill.total_func).minus(a.rows[0]?.f ?? 0),
    vatOpen: new Decimal(bill.vat_amount).minus(a.rows[0]?.v ?? 0),
    bill,
  };
}

/**
 * Pays bills: Dr AP at each bill's historical functional value, Cr bank (net of withholding),
 * Cr withholding payable, and realized FX (spec 4.3). Withholding is on the amount before VAT,
 * computed in the functional currency, and only for functional-currency payments.
 */
export async function payBills(
  c: PoolClient,
  raw: z.input<typeof paymentInput>,
  by: string,
): Promise<{
  id: string;
  docNo: number;
  withholding: string;
  withholdingSource: WithholdingSource;
  realizedFx: string;
  replayed: boolean;
}> {
  const x = paymentInput.parse(raw);
  const requestHash = createHash('sha256').update(canonicalJson(x)).digest('hex');
  await c.query("select pg_advisory_xact_lock(hashtext('ap.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const prior = await c.query<{
    id: string;
    doc_no: string;
    withholding: string;
    withholding_source: WithholdingSource;
    realized_fx: string;
    request_hash: string;
  }>(
    'select id, doc_no, withholding, withholding_source, realized_fx, request_hash from ap.payment where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    const p = prior.rows[0];
    if (p.request_hash !== requestHash)
      throw new ApError('operation key reused with a different payment');
    return {
      id: p.id,
      docNo: Number(p.doc_no),
      withholding: new Decimal(p.withholding).toFixed(),
      withholdingSource: p.withholding_source,
      realizedFx: new Decimal(p.realized_fx).toFixed(),
      replayed: true,
    };
  }

  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const fm = await minorUnits(c, fc);
  if (x.currency !== fc && !x.rate)
    throw new ApError(`an exchange rate is required for ${x.currency}`);
  const rate = x.currency === fc ? '1' : (x.rate as string);
  const fx = await c.query<{
    fx_gain_account_id: string | null;
    fx_loss_account_id: string | null;
  }>(
    'select fx_gain_account_id, fx_loss_account_id from ledger.company_settings where company_id = $1',
    [x.companyId],
  );
  const wh = await withholdingFor(
    c,
    x.companyId,
    x.vendorId,
    x.paymentDate,
    x.confirmUnverifiedWithholding,
  );
  if (wh.source !== 'none' && new Decimal(wh.rate).greaterThan(0) && x.currency !== fc) {
    throw new ApError('withholding on foreign-currency payments is not supported yet');
  }

  const perBill = new Map<string, Decimal>();
  for (const a of x.allocations)
    perBill.set(a.billId, (perBill.get(a.billId) ?? new Decimal(0)).plus(a.amount));
  let gross = new Decimal(0);
  let historical = new Decimal(0);
  let base = new Decimal(0);
  const allocs: { billId: string; amount: Decimal; share: Decimal; vatShare: Decimal }[] = [];
  for (const [billId, amt] of [...perBill].sort(([p], [q]) => (p < q ? -1 : 1))) {
    const { open, funcOpen, vatOpen, bill } = await billSettlement(c, billId);
    if (bill.vendor_id !== x.vendorId) throw new ApError("allocation to another vendor's bill");
    if (bill.currency !== x.currency) throw new ApError('payment and bill currencies differ');
    if (x.paymentDate < bill.bill_date)
      throw new ApError('a payment cannot be dated before its bill');
    if (amt.greaterThan(open)) throw new ApError('allocation exceeds the open balance');
    const closing = amt.equals(open);
    const share = closing ? funcOpen : roundTo(amt.times(bill.rate), fm);
    // The VAT part of this payment; the closing payment takes whatever VAT is left.
    const vatShare = closing
      ? vatOpen
      : roundTo(amt.times(bill.vat_amount).dividedBy(bill.total), fm);
    gross = gross.plus(amt);
    historical = historical.plus(share);
    base = base.plus(amt.minus(vatShare));
    allocs.push({ billId, amount: amt, share, vatShare });
  }
  const atPayment = roundTo(gross.times(rate), fm);
  const whFunc = roundTo(roundTo(base.times(rate), fm).times(wh.rate).dividedBy(100), fm);
  const netFunc = atPayment.minus(whFunc);
  // Functional-currency payments only carry withholding, so the bank amount in transaction currency is exact.
  const net = x.currency === fc ? gross.minus(whFunc) : gross;
  const realized = atPayment.minus(historical);
  const rateObj =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.paymentDate };
  const apAccount = x.currency === fc ? s.ap_account_id : s.ap_foreign_account_id;
  const lines: Parameters<typeof post>[1]['lines'] = [
    {
      accountId: apAccount,
      side: 'debit',
      amount: gross.toFixed(),
      currency: x.currency,
      rate: rateObj,
      functionalAmount: historical.toFixed(),
      partner: { type: 'vendor', id: x.vendorId },
    },
    {
      accountId: x.bankAccountId,
      side: 'credit',
      amount: net.toFixed(),
      currency: x.currency,
      rate: rateObj,
      functionalAmount: netFunc.toFixed(),
    },
  ];
  if (!whFunc.isZero()) {
    lines.push({
      accountId: s.withholding_account_id,
      side: 'credit',
      amount: whFunc.toFixed(),
      currency: fc,
      memo: `Withholding ${wh.rate}% (${wh.source})`,
    });
  }
  if (!realized.isZero()) {
    const acc = realized.isPositive()
      ? fx.rows[0]?.fx_loss_account_id
      : fx.rows[0]?.fx_gain_account_id;
    if (!acc) throw new PostingError('FX gain/loss accounts are not set');
    lines.push({
      accountId: acc,
      side: realized.isPositive() ? 'debit' : 'credit',
      amount: realized.abs().toFixed(),
      currency: fc,
    });
  }
  const docNo = await nextDocNo(c, x.companyId, 'ap.payment');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `ap.payment:${x.operationKey}`,
      accountingDate: x.paymentDate,
      source: { module: 'ap', docType: 'payment', docId: String(docNo) },
      memo: `Payment ${docNo}`,
      lines,
    },
    by,
  );
  const p = await c.query<{ id: string }>(
    `insert into ap.payment (company_id, doc_no, vendor_id, payment_date, currency, rate, gross, withholding, withholding_rate,
       withholding_source, realized_fx, bank_account_id, operation_key, request_hash, journal_entry_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
    [
      x.companyId,
      docNo,
      x.vendorId,
      x.paymentDate,
      x.currency,
      rate,
      gross.toFixed(),
      whFunc.toFixed(),
      wh.rate,
      wh.source,
      realized.toFixed(),
      x.bankAccountId,
      x.operationKey,
      requestHash,
      entry.id,
      by,
    ],
  );
  const id = p.rows[0]?.id as string;
  for (const a of allocs) {
    await c.query(
      'insert into ap.allocation (company_id, bill_id, payment_id, amount, amount_func_at_bill, vat_share, applied_on) values ($1,$2,$3,$4,$5,$6,$7)',
      [
        x.companyId,
        a.billId,
        id,
        a.amount.toFixed(),
        a.share.toFixed(),
        a.vatShare.toFixed(),
        x.paymentDate,
      ],
    );
  }
  return {
    id,
    docNo,
    withholding: whFunc.toFixed(),
    withholdingSource: wh.source,
    realizedFx: realized.toFixed(),
    replayed: false,
  };
}

/** Payables aging as of a date (settlements dated after asOf are ignored). */
export async function apAging(c: PoolClient, companyId: string, asOf: string) {
  const r = await c.query<{
    id: string;
    doc_no: string;
    vendor_id: string;
    currency: string;
    due_date: string;
    total: string;
    settled: string | null;
    minor_units: number;
  }>(
    `select b.id, b.doc_no, b.vendor_id, b.currency, to_char(b.due_date, 'YYYY-MM-DD') as due_date, b.total, cu.minor_units,
            (select sum(a.amount) from ap.allocation a where a.bill_id = b.id and a.applied_on <= $2::date) as settled
       from ap.bill b join ledger.currency cu on cu.code = b.currency
      where b.company_id = $1 and b.bill_date <= $2::date`,
    [companyId, asOf],
  );
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  return r.rows
    .map((x) => {
      const open = new Decimal(x.total).minus(x.settled ?? 0);
      const days = Math.floor((day(asOf) - day(x.due_date)) / 86_400_000);
      const bucket =
        days <= 0
          ? 'current'
          : days <= 30
            ? '1-30'
            : days <= 60
              ? '31-60'
              : days <= 90
                ? '61-90'
                : '90+';
      return {
        id: x.id,
        docNo: Number(x.doc_no),
        vendorId: x.vendor_id,
        currency: x.currency,
        open: open.toFixed(x.minor_units),
        daysPastDue: Math.max(days, 0),
        bucket,
      };
    })
    .filter((x) => !new Decimal(x.open).isZero());
}

export const openingBillInput = z.object({
  companyId: z.uuid(),
  vendorId: z.uuid(),
  /** The vendor's invoice number (as in the old system). */
  vendorInvoiceNo: z.string().min(1).max(60),
  sourceDocNo: z.string().min(1).max(60).optional(),
  billDate: z.iso.date(),
  dueDate: z.iso.date().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rate: rateIn.optional(),
  /** The amount still open, including VAT, in the bill currency. */
  amount: money,
  /** The VAT part of the open amount: withholding at payment is computed on the rest. */
  vatAmount: money.optional(),
  /** Value in the functional currency at cutover, when the old system revalued it. */
  functionalAmount: money.optional(),
  /** The cutover date the balance posts on (default: the bill date). */
  postingDate: z.iso.date().optional(),
  operationKey: z.string().min(1).max(100),
});

/**
 * An open vendor bill brought from the old system (T40): Dr opening clearing / Cr AP (control,
 * with the vendor). It is paid and aged like any bill; purchases and input VAT were already in
 * the old books, so nothing else posts.
 */
export async function recordOpeningBill(
  c: PoolClient,
  raw: z.input<typeof openingBillInput>,
  by: string,
): Promise<{ id: string; docNo: number; replayed: boolean }> {
  const x = openingBillInput.parse(raw);
  const requestHash = createHash('sha256').update(canonicalJson(x)).digest('hex');
  const prior = await c.query<{ id: string; doc_no: string; request_hash: string }>(
    'select id, doc_no, request_hash from ap.bill where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new ApError('operation key reused with a different bill');
    return { id: prior.rows[0].id, docNo: Number(prior.rows[0].doc_no), replayed: true };
  }
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const vendor = await c.query<{ terms_days: number; withholding_status: string }>(
    'select terms_days, withholding_status from ap.vendor where id = $1 and company_id = $2',
    [x.vendorId, x.companyId],
  );
  if (!vendor.rows[0]) throw new ApError('vendor not found');
  // Withholding is computed on the amount before VAT: without the VAT part it would take too much.
  if (vendor.rows[0].withholding_status !== 'exempt' && x.vatAmount === undefined)
    throw new ApError(
      'give the VAT part of the open amount (vatAmount): this vendor is subject to withholding',
    );
  if (x.currency !== fc && !x.rate && !x.functionalAmount)
    throw new ApError(`the original rate (or the functional amount) is required for ${x.currency}`);
  const rate =
    x.currency === fc
      ? '1'
      : x.functionalAmount
        ? new Decimal(x.functionalAmount)
            .dividedBy(x.amount)
            .toDecimalPlaces(10, Decimal.ROUND_HALF_UP)
            .toFixed()
        : (x.rate as string);
  const m = await minorUnits(c, x.currency);
  const total = roundTo(new Decimal(x.amount), m);
  const vat = roundTo(new Decimal(x.vatAmount ?? 0), m);
  if (total.lte(0)) throw new ApError('the open amount must be positive');
  if (vat.gt(total)) throw new ApError('the VAT part cannot exceed the open amount');
  const fm = await minorUnits(c, fc);
  const totalFunc = x.functionalAmount
    ? roundTo(new Decimal(x.functionalAmount), fm)
    : roundTo(total.times(rate), fm);
  const clearing = await openingAccount(c, x.companyId);
  const rateObj =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.billDate };
  const docNo = await nextDocNo(c, x.companyId, 'ap.bill');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `ap.opening:${x.operationKey}`,
      accountingDate: x.postingDate ?? x.billDate,
      source: {
        module: 'ap',
        docType: 'opening_bill',
        docId: `${x.vendorId}:${x.vendorInvoiceNo}`,
      },
      memo: `Opening bill ${x.vendorInvoiceNo}`,
      lines: [
        { accountId: clearing, side: 'debit', amount: totalFunc.toFixed(), currency: fc },
        {
          accountId: x.currency === fc ? s.ap_account_id : s.ap_foreign_account_id,
          side: 'credit',
          amount: total.toFixed(),
          currency: x.currency,
          rate: rateObj,
          partner: { type: 'vendor', id: x.vendorId },
        },
      ],
    },
    by,
  );
  const due =
    x.dueDate ??
    (() => {
      const d = new Date(`${x.billDate}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + (vendor.rows[0]?.terms_days ?? 30));
      return d.toISOString().slice(0, 10);
    })();
  const b = await c.query<{ id: string }>(
    `insert into ap.bill (company_id, doc_no, vendor_id, vendor_invoice_no, bill_date, due_date, currency, rate, subtotal, vat_amount,
       total, total_func, vat_deductible, operation_key, journal_entry_id, created_by, request_hash, is_opening, source_doc_no)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,$14,$15,$16,true,$17) returning id`,
    [
      x.companyId,
      docNo,
      x.vendorId,
      x.vendorInvoiceNo,
      x.billDate,
      due,
      x.currency,
      rate,
      total.minus(vat).toFixed(),
      vat.toFixed(),
      total.toFixed(),
      totalFunc.toFixed(),
      x.operationKey,
      entry.id,
      by,
      requestHash,
      x.sourceDocNo ?? null,
    ],
  );
  return { id: b.rows[0]?.id as string, docNo, replayed: false };
}
