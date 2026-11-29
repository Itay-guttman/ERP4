import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { openingAccount, post, PostingError, roundTo } from '@erp4/ledger';

/**
 * Accounts receivable (spec 6). Every function runs inside the caller's command transaction
 * (withSession), so documents, ledger entries, audit and outbox commit together.
 */

export class ArError extends Error {}

const DEC = /^\d{1,14}(\.\d{1,6})?$/;
const money = z.string().regex(DEC);
const rateIn = z.string().regex(/^\d{1,10}(\.\d{1,10})?$/);

async function minorUnits(c: PoolClient, ccy: string): Promise<number> {
  const r = await c.query<{ minor_units: number }>(
    'select minor_units from ledger.currency where code = $1',
    [ccy],
  );
  if (r.rows[0] === undefined) throw new ArError(`unknown currency ${ccy}`);
  return r.rows[0].minor_units;
}

async function functional(c: PoolClient, companyId: string): Promise<string> {
  const r = await c.query<{ functional_currency: string }>(
    'select functional_currency from ledger.company_settings where company_id = $1',
    [companyId],
  );
  const fc = r.rows[0]?.functional_currency;
  if (!fc) throw new ArError('company has no ledger settings');
  return fc;
}

/** Gapless document number per company and series (locked row, never a sequence). */
export async function nextDocNo(c: PoolClient, companyId: string, series: string): Promise<number> {
  await c.query(
    'insert into ar.doc_series (company_id, series, next_no) values ($1, $2, 1) on conflict do nothing',
    [companyId, series],
  );
  const r = await c.query<{ n: string }>(
    'update ar.doc_series set next_no = next_no + 1 where company_id = $1 and series = $2 returning next_no - 1 as n',
    [companyId, series],
  );
  return Number(r.rows[0]?.n);
}

/** Israeli VAT, verified 28.11.2026: 18% from 1.1.2025 (specs/research/regulation-il-us.md). */
export const IL_TAX_CODES = [
  {
    code: 'VAT',
    kind: 'output',
    rate: '18',
    validFrom: '2025-01-01',
    source: 'https://www.gov.il/he/pages/vat-history',
  },
  {
    code: 'VAT',
    kind: 'output',
    rate: '17',
    validFrom: '2015-10-01',
    source: 'https://www.gov.il/he/pages/vat-history',
  },
  {
    code: 'EXEMPT',
    kind: 'exempt',
    rate: '0',
    validFrom: '2000-01-01',
    source: 'https://www.gov.il/he/pages/vat-history',
  },
  {
    code: 'ZERO',
    kind: 'zero',
    rate: '0',
    validFrom: '2000-01-01',
    source: 'https://www.gov.il/he/pages/vat-history',
  },
] as const;

export async function setupAr(
  c: PoolClient,
  companyId: string,
  accounts: { ar: string; arForeign: string; sales: string; outputVat: string },
): Promise<void> {
  await c.query(
    `insert into ar.settings (company_id, ar_account_id, ar_foreign_account_id, sales_account_id, output_vat_account_id)
     values ($1,$2,$3,$4,$5) on conflict (company_id) do nothing`,
    [companyId, accounts.ar, accounts.arForeign, accounts.sales, accounts.outputVat],
  );
  for (const t of IL_TAX_CODES) {
    await c.query(
      `insert into tax.tax_code (company_id, code, kind, rate, valid_from, gl_account_id, source_url)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
      [
        companyId,
        t.code,
        t.kind,
        t.rate,
        t.validFrom,
        t.kind === 'output' ? accounts.outputVat : null,
        t.source,
      ],
    );
  }
}

export const customerInput = z.object({
  companyId: z.uuid(),
  code: z.string().min(1).max(40),
  nameHe: z.string().min(1).max(200),
  nameEn: z.string().min(1).max(200),
  vatId: z.string().max(20).optional(),
  isLicensedDealer: z.boolean().default(true),
  currency: z.string().regex(/^[A-Z]{3}$/),
  termsDays: z.number().int().min(0).max(365).default(30),
  creditLimit: z
    .string()
    .regex(/^\d{1,14}(\.\d{1,2})?$/)
    .optional(),
  /** Mobile number (WhatsApp). */
  phone: z
    .string()
    .regex(/^\+?[0-9 ()-]{6,20}$/)
    .optional(),
});

export async function createCustomer(
  c: PoolClient,
  raw: z.input<typeof customerInput>,
): Promise<string> {
  const x = customerInput.parse(raw);
  const r = await c.query<{ id: string }>(
    `insert into ar.customer (company_id, code, name_he, name_en, vat_id, is_licensed_dealer, currency, terms_days, credit_limit, phone)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      x.companyId,
      x.code,
      x.nameHe,
      x.nameEn,
      x.vatId ?? null,
      x.isLicensedDealer,
      x.currency,
      x.termsDays,
      x.creditLimit ?? null,
      x.phone ?? null,
    ],
  );
  return r.rows[0]?.id as string;
}

async function taxRate(
  c: PoolClient,
  companyId: string,
  code: string,
  date: string,
): Promise<string> {
  const r = await c.query<{ rate: string }>(
    `select rate from tax.tax_code where company_id = $1 and code = $2 and valid_from <= $3::date
       and (valid_to is null or valid_to >= $3::date) order by valid_from desc limit 1`,
    [companyId, code, date],
  );
  const rate = r.rows[0]?.rate;
  if (rate === undefined) throw new ArError(`no tax code ${code} valid on ${date}`);
  return new Decimal(rate).toFixed();
}

interface Settings {
  ar_account_id: string;
  ar_foreign_account_id: string;
  sales_account_id: string;
  output_vat_account_id: string;
}
async function settings(c: PoolClient, companyId: string): Promise<Settings> {
  const r = await c.query<Settings>('select * from ar.settings where company_id = $1', [companyId]);
  if (!r.rows[0]) throw new ArError('AR is not set up for this company');
  return r.rows[0];
}

export const invoiceInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  // Code 320 (invoice-receipt) arrives with payment capture in the same document.
  docType: z.enum(['tax_invoice']).default('tax_invoice'),
  issueDate: z.iso.date(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rate: rateIn.optional(),
  operationKey: z.string().min(1).max(200),
  lines: z
    .array(
      z.object({
        description: z.string().min(1).max(500),
        quantity: money,
        unitPrice: money,
        taxCode: z.string().min(1).max(20),
      }),
    )
    .min(1)
    .max(500),
});

export interface IssuedDoc {
  id: string;
  docNo: number;
  total: string;
  vat: string;
  journalEntryId: string;
}

/** Issues a tax invoice: number, VAT per line, and a GL entry (Dr AR, Cr sales, Cr output VAT). */
export async function issueInvoice(
  c: PoolClient,
  raw: z.input<typeof invoiceInput>,
  by: string,
): Promise<IssuedDoc> {
  const x = invoiceInput.parse(raw);
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const cust = await c.query<{ terms_days: number }>(
    'select terms_days from ar.customer where id = $1',
    [x.customerId],
  );
  if (!cust.rows[0]) throw new ArError('customer not found');
  if (x.currency !== fc && !x.rate)
    throw new ArError(`an exchange rate is required for ${x.currency}`);
  const rate = x.currency === fc ? '1' : (x.rate as string);
  const m = await minorUnits(c, x.currency);

  let subtotal = new Decimal(0);
  let vat = new Decimal(0);
  const lines = [];
  for (const [i, l] of x.lines.entries()) {
    const tr = await taxRate(c, x.companyId, l.taxCode, x.issueDate);
    const net = roundTo(new Decimal(l.quantity).times(l.unitPrice), m);
    const lineVat = roundTo(net.times(tr).dividedBy(100), m);
    subtotal = subtotal.plus(net);
    vat = vat.plus(lineVat);
    lines.push({ ...l, lineNo: i + 1, taxRate: tr, net, lineVat });
  }
  const total = subtotal.plus(vat);
  if (total.isZero()) throw new ArError('invoice total is zero');

  const arAccount = x.currency === fc ? s.ar_account_id : s.ar_foreign_account_id;
  const rateObj =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.issueDate };
  const glLines = [
    {
      accountId: arAccount,
      side: 'debit' as const,
      amount: total.toFixed(),
      currency: x.currency,
      rate: rateObj,
      partner: { type: 'customer' as const, id: x.customerId },
    },
    {
      accountId: s.sales_account_id,
      side: 'credit' as const,
      amount: subtotal.toFixed(),
      currency: x.currency,
      rate: rateObj,
    },
    ...(vat.isZero()
      ? []
      : [
          {
            accountId: s.output_vat_account_id,
            side: 'credit' as const,
            amount: vat.toFixed(),
            currency: x.currency,
            rate: rateObj,
            taxCode: 'VAT',
          },
        ]),
  ].filter((l) => !new Decimal(l.amount).isZero());

  const docNo = await nextDocNo(c, x.companyId, `ar.${x.docType}`);
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: x.operationKey,
      accountingDate: x.issueDate,
      source: { module: 'ar', docType: x.docType, docId: String(docNo) },
      memo: `Invoice ${docNo}`,
      lines: glLines.map((l) => ({ ...l, rate: l.rate })),
    },
    by,
  );
  if (entry.replayed) throw new ArError('this operation was already posted');
  const fm = await minorUnits(c, fc);
  const totalFunc = roundTo(total.times(rate), fm);
  const due = new Date(`${x.issueDate}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + (cust.rows[0].terms_days ?? 30));
  const inv = await c.query<{ id: string }>(
    `insert into ar.invoice (company_id, doc_type, doc_no, customer_id, issue_date, due_date, currency, rate, subtotal,
       vat_amount, total, total_func, journal_entry_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [
      x.companyId,
      x.docType,
      docNo,
      x.customerId,
      x.issueDate,
      due.toISOString().slice(0, 10),
      x.currency,
      rate,
      subtotal.toFixed(),
      vat.toFixed(),
      total.toFixed(),
      totalFunc.toFixed(),
      entry.id,
      by,
    ],
  );
  const id = inv.rows[0]?.id as string;
  for (const l of lines) {
    await c.query(
      `insert into ar.invoice_line (invoice_id, company_id, line_no, description, quantity, unit_price, tax_code, tax_rate, line_net, line_vat)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        x.companyId,
        l.lineNo,
        l.description,
        l.quantity,
        l.unitPrice,
        l.taxCode,
        l.taxRate,
        l.net.toFixed(),
        l.lineVat.toFixed(),
      ],
    );
  }
  return { id, docNo, total: total.toFixed(), vat: vat.toFixed(), journalEntryId: entry.id };
}

/**
 * Historical functional value of settling `amt` of an invoice. The settlement that closes the
 * invoice takes exactly what is left, so the control account never keeps rounding crumbs.
 */
export function settlementShare(
  amt: Decimal,
  open: Decimal,
  funcOpen: Decimal,
  rate: string,
  fm: number,
): Decimal {
  return amt.equals(open) ? funcOpen : roundTo(amt.times(rate), fm);
}

/** Open balance of an invoice in its own currency: total minus receipts and credit notes allocated. */
export async function openBalance(
  c: PoolClient,
  invoiceId: string,
): Promise<{
  open: Decimal;
  /** Functional value still on the books for this invoice (closes it exactly when fully settled). */
  funcOpen: Decimal;
  invoice: {
    total: string;
    total_func: string;
    currency: string;
    rate: string;
    customer_id: string;
    company_id: string;
    doc_type: string;
  };
}> {
  const inv = await c.query<{
    total: string;
    total_func: string;
    currency: string;
    rate: string;
    customer_id: string;
    company_id: string;
    doc_type: string;
  }>(
    'select total, total_func, currency, rate, customer_id, company_id, doc_type from ar.invoice where id = $1 for update',
    [invoiceId],
  );
  const invoice = inv.rows[0];
  if (!invoice) throw new ArError('invoice not found');
  const a = await c.query<{ s: string | null; f: string | null }>(
    'select sum(amount) as s, sum(amount_func_at_invoice) as f from ar.allocation where invoice_id = $1',
    [invoiceId],
  );
  return {
    open: new Decimal(invoice.total).minus(a.rows[0]?.s ?? 0),
    funcOpen: new Decimal(invoice.total_func).minus(a.rows[0]?.f ?? 0),
    invoice,
  };
}

export const creditNoteInput = z.object({
  companyId: z.uuid(),
  invoiceId: z.uuid(),
  issueDate: z.iso.date(),
  /** Fraction of the invoice credited, as the net amount before VAT in invoice currency. */
  netAmount: money,
  operationKey: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
});

/** A credit note mirrors part of an invoice at the invoice's own rate and reduces its open balance. */
export async function issueCreditNote(
  c: PoolClient,
  raw: z.input<typeof creditNoteInput>,
  by: string,
): Promise<IssuedDoc> {
  const x = creditNoteInput.parse(raw);
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const { open, funcOpen, invoice } = await openBalance(c, x.invoiceId);
  if (invoice.doc_type === 'credit_note') throw new ArError('cannot credit a credit note');
  if (invoice.doc_type === 'opening')
    throw new ArError(
      'an opening balance is settled by a receipt, not a credit note (no VAT was posted here)',
    );
  const m = await minorUnits(c, invoice.currency);
  const original = await c.query<{ subtotal: string; vat_amount: string }>(
    'select subtotal, vat_amount from ar.invoice where id = $1',
    [x.invoiceId],
  );
  const sub = new Decimal(original.rows[0]?.subtotal ?? 0);
  const net = new Decimal(x.netAmount);
  if (net.greaterThan(sub)) throw new ArError('credit exceeds the invoice net amount');
  const vat = sub.isZero()
    ? new Decimal(0)
    : roundTo(new Decimal(original.rows[0]?.vat_amount ?? 0).times(net).dividedBy(sub), m);
  const total = net.plus(vat);
  if (total.greaterThan(open)) throw new ArError('credit exceeds the open balance');
  const rateObj =
    invoice.currency === fc
      ? undefined
      : {
          value: new Decimal(invoice.rate).toFixed(),
          type: 'historical' as const,
          source: 'invoice',
          date: x.issueDate,
        };
  const arAccount = invoice.currency === fc ? s.ar_account_id : s.ar_foreign_account_id;
  const fm = await minorUnits(c, fc);
  const share = settlementShare(total, open, funcOpen, invoice.rate, fm);
  // Fix every line's functional value so a closing credit note balances exactly.
  const vatFunc = roundTo(vat.times(invoice.rate), fm);
  const salesFunc = share.minus(vatFunc);
  const foreign = invoice.currency !== fc;
  const docNo = await nextDocNo(c, x.companyId, 'ar.credit_note');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: x.operationKey,
      accountingDate: x.issueDate,
      source: { module: 'ar', docType: 'credit_note', docId: String(docNo) },
      memo: `Credit note ${docNo}: ${x.reason}`,
      lines: [
        {
          accountId: s.sales_account_id,
          side: 'debit',
          amount: net.toFixed(),
          currency: invoice.currency,
          rate: rateObj,
          ...(foreign ? { functionalAmount: salesFunc.toFixed() } : {}),
        },
        ...(vat.isZero()
          ? []
          : [
              {
                accountId: s.output_vat_account_id,
                side: 'debit' as const,
                amount: vat.toFixed(),
                currency: invoice.currency,
                rate: rateObj,
                ...(foreign ? { functionalAmount: vatFunc.toFixed() } : {}),
                taxCode: 'VAT',
              },
            ]),
        {
          accountId: arAccount,
          side: 'credit',
          amount: total.toFixed(),
          currency: invoice.currency,
          rate: rateObj,
          ...(invoice.currency === fc ? {} : { functionalAmount: share.toFixed() }),
          partner: { type: 'customer', id: invoice.customer_id },
        },
      ],
    },
    by,
  );
  const totalFunc = share;
  const cn = await c.query<{ id: string }>(
    `insert into ar.invoice (company_id, doc_type, doc_no, customer_id, issue_date, due_date, currency, rate, subtotal,
       vat_amount, total, total_func, credit_of_id, journal_entry_id, created_by)
     values ($1,'credit_note',$2,$3,$4,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
    [
      x.companyId,
      docNo,
      invoice.customer_id,
      x.issueDate,
      invoice.currency,
      invoice.rate,
      net.toFixed(),
      vat.toFixed(),
      total.toFixed(),
      totalFunc.toFixed(),
      x.invoiceId,
      entry.id,
      by,
    ],
  );
  const id = cn.rows[0]?.id as string;
  await c.query(
    `insert into ar.allocation (company_id, invoice_id, credit_note_id, amount, amount_func_at_invoice, applied_on) values ($1,$2,$3,$4,$5,$6)`,
    [x.companyId, x.invoiceId, id, total.toFixed(), totalFunc.toFixed(), x.issueDate],
  );
  return { id, docNo, total: total.toFixed(), vat: vat.toFixed(), journalEntryId: entry.id };
}

export const receiptInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  receiptDate: z.iso.date(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rate: rateIn.optional(),
  amount: money,
  bankAccountId: z.uuid(),
  /** How the customer paid (unified file D120). */
  paymentMethod: z
    .enum(['cash', 'cheque', 'credit_card', 'bank_transfer', 'standing_order', 'other'])
    .default('bank_transfer'),
  /** Cheque details (bank, branch, account, number, due date) when paid by cheque. */
  cheque: z
    .object({
      bank: z.string().regex(/^\d{1,10}$/),
      branch: z.string().regex(/^\d{1,10}$/),
      account: z.string().regex(/^[\d\\/-]{1,20}$/),
      number: z.string().regex(/^\d{1,10}$/),
      dueDate: z.iso.date(),
    })
    .optional(),
  operationKey: z.string().min(1).max(200),
  allocations: z
    .array(z.object({ invoiceId: z.uuid(), amount: money }))
    .max(200)
    .default([]),
});

/**
 * Records a receipt: Dr bank at the receipt rate; Cr AR per allocation at the invoice's historical
 * functional value; the difference is realized FX (spec 4.3). Unallocated money stays on account.
 */
export async function recordReceipt(
  c: PoolClient,
  raw: z.input<typeof receiptInput>,
  by: string,
): Promise<{ id: string; docNo: number; realizedFx: string; journalEntryId: string }> {
  const x = receiptInput.parse(raw);
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const fx = await c.query<{
    fx_gain_account_id: string | null;
    fx_loss_account_id: string | null;
  }>(
    'select fx_gain_account_id, fx_loss_account_id from ledger.company_settings where company_id = $1',
    [x.companyId],
  );
  if (x.currency !== fc && !x.rate)
    throw new ArError(`an exchange rate is required for ${x.currency}`);
  const rate = x.currency === fc ? '1' : (x.rate as string);
  const fm = await minorUnits(c, fc);
  const amount = new Decimal(x.amount);
  const arAccount = x.currency === fc ? s.ar_account_id : s.ar_foreign_account_id;
  const receiptRate =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.receiptDate };

  let allocated = new Decimal(0);
  let historicalFunc = new Decimal(0);
  const allocs: { invoiceId: string; amount: Decimal; funcAtInvoice: Decimal }[] = [];
  // One allocation per invoice, locked in id order (no double counting, no deadlocks).
  const perInvoice = new Map<string, Decimal>();
  for (const a of x.allocations) {
    perInvoice.set(a.invoiceId, (perInvoice.get(a.invoiceId) ?? new Decimal(0)).plus(a.amount));
  }
  for (const [invoiceId, amt] of [...perInvoice].sort(([p], [q]) => (p < q ? -1 : 1))) {
    const a = { invoiceId };
    const { open, funcOpen, invoice } = await openBalance(c, invoiceId);
    if (invoice.customer_id !== x.customerId)
      throw new ArError("allocation to another customer's invoice");
    if (invoice.currency !== x.currency) throw new ArError('receipt and invoice currencies differ');
    if (invoice.doc_type === 'credit_note')
      throw new ArError('cannot allocate a receipt to a credit note');
    if (amt.greaterThan(open)) throw new ArError('allocation exceeds the open balance');
    const share = settlementShare(amt, open, funcOpen, invoice.rate, fm);
    allocated = allocated.plus(amt);
    historicalFunc = historicalFunc.plus(share);
    allocs.push({ invoiceId: a.invoiceId, amount: amt, funcAtInvoice: share });
  }
  if (allocated.greaterThan(amount)) throw new ArError('allocations exceed the receipt amount');

  const receiptFunc = roundTo(amount.times(rate), fm);
  const allocatedAtReceipt = roundTo(allocated.times(rate), fm);
  const unallocated = amount.minus(allocated);
  // Gain when we received more functional value than was booked at invoice time.
  const realized = allocatedAtReceipt.minus(historicalFunc);
  const lines: Parameters<typeof post>[1]['lines'] = [
    {
      accountId: x.bankAccountId,
      side: 'debit',
      amount: amount.toFixed(),
      currency: x.currency,
      rate: receiptRate,
      functionalAmount: receiptFunc.toFixed(),
    },
  ];
  if (!allocated.isZero()) {
    lines.push({
      accountId: arAccount,
      side: 'credit',
      amount: allocated.toFixed(),
      currency: x.currency,
      rate: receiptRate,
      functionalAmount: historicalFunc.toFixed(),
      partner: { type: 'customer', id: x.customerId },
    });
  }
  if (!unallocated.isZero()) {
    lines.push({
      accountId: arAccount,
      side: 'credit',
      amount: unallocated.toFixed(),
      currency: x.currency,
      rate: receiptRate,
      functionalAmount: receiptFunc.minus(allocatedAtReceipt).toFixed(),
      partner: { type: 'customer', id: x.customerId },
    });
  }
  if (!realized.isZero()) {
    const acc = realized.isPositive()
      ? fx.rows[0]?.fx_gain_account_id
      : fx.rows[0]?.fx_loss_account_id;
    if (!acc) throw new PostingError('FX gain/loss accounts are not set');
    lines.push({
      accountId: acc,
      side: realized.isPositive() ? 'credit' : 'debit',
      amount: realized.abs().toFixed(),
      currency: fc,
    });
  }
  const docNo = await nextDocNo(c, x.companyId, 'ar.receipt');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: x.operationKey,
      accountingDate: x.receiptDate,
      source: { module: 'ar', docType: 'receipt', docId: String(docNo) },
      memo: `Receipt ${docNo}`,
      lines,
    },
    by,
  );
  const r = await c.query<{ id: string }>(
    `insert into ar.receipt (company_id, doc_no, customer_id, receipt_date, currency, rate, amount, bank_account_id, journal_entry_id, created_by, unallocated_func, payment_method, cheque)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
    [
      x.companyId,
      docNo,
      x.customerId,
      x.receiptDate,
      x.currency,
      rate,
      amount.toFixed(),
      x.bankAccountId,
      entry.id,
      by,
      receiptFunc.minus(allocatedAtReceipt).toFixed(),
      x.paymentMethod,
      x.cheque ? JSON.stringify(x.cheque) : null,
    ],
  );
  const id = r.rows[0]?.id as string;
  for (const a of allocs) {
    await c.query(
      'insert into ar.allocation (company_id, invoice_id, receipt_id, amount, amount_func_at_invoice, applied_on) values ($1,$2,$3,$4,$5,$6)',
      [x.companyId, a.invoiceId, id, a.amount.toFixed(), a.funcAtInvoice.toFixed(), x.receiptDate],
    );
  }
  return { id, docNo, realizedFx: realized.toFixed(), journalEntryId: entry.id };
}

/** Money of a receipt not yet applied to invoices (on account). */
export async function receiptOpen(c: PoolClient, receiptId: string) {
  // Receipts are insert-only for the runtime role, so serialize applications with an advisory lock.
  await c.query("select pg_advisory_xact_lock(hashtext('ar.receipt:' || $1))", [receiptId]);
  const r = await c.query<{
    unallocated_func: string;
    receipt_date: string;
    amount: string;
    rate: string;
    currency: string;
    customer_id: string;
    company_id: string;
  }>(
    "select amount, rate, currency, customer_id, company_id, unallocated_func, to_char(receipt_date, 'YYYY-MM-DD') as receipt_date from ar.receipt where id = $1",
    [receiptId],
  );
  const receipt = r.rows[0];
  if (!receipt) throw new ArError('receipt not found');
  const a = await c.query<{ s: string | null; f: string | null }>(
    'select sum(amount) as s, sum(amount_func_at_receipt) as f from ar.allocation where receipt_id = $1',
    [receiptId],
  );
  return {
    open: new Decimal(receipt.amount).minus(a.rows[0]?.s ?? 0),
    /** On-account functional value not yet removed by applications. */
    funcOnAccount: new Decimal(receipt.unallocated_func).minus(a.rows[0]?.f ?? 0),
    receipt,
  };
}

export const applyInput = z.object({
  companyId: z.uuid(),
  receiptId: z.uuid(),
  invoiceId: z.uuid(),
  amount: money,
  applyDate: z.iso.date(),
  operationKey: z.string().min(1).max(200),
});

/**
 * Applies on-account money from an earlier receipt to an invoice (spec 6 "application").
 * In a foreign currency the on-account part sits at the receipt rate and the invoice at its own
 * rate; the difference is realized FX, posted now.
 */
export async function applyReceipt(
  c: PoolClient,
  raw: z.input<typeof applyInput>,
  by: string,
): Promise<{ realizedFx: string; replayed?: boolean }> {
  const x = applyInput.parse(raw);
  const fc = await functional(c, x.companyId);
  const fm = await minorUnits(c, fc);
  const amt = new Decimal(x.amount);
  // Lock in a fixed order: receipt first, then invoice.
  const { open: rOpen, funcOnAccount, receipt } = await receiptOpen(c, x.receiptId);
  const done = await c.query(
    'select 1 from ar.allocation where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (done.rowCount) return { realizedFx: '0', replayed: true };
  const { open, funcOpen, invoice } = await openBalance(c, x.invoiceId);
  if (receipt.customer_id !== invoice.customer_id)
    throw new ArError("allocation to another customer's invoice");
  if (receipt.currency !== invoice.currency)
    throw new ArError('receipt and invoice currencies differ');
  if (invoice.doc_type === 'credit_note')
    throw new ArError('cannot allocate a receipt to a credit note');
  if (amt.greaterThan(rOpen)) throw new ArError('amount exceeds the money left on the receipt');
  if (amt.greaterThan(open)) throw new ArError('allocation exceeds the open balance');
  const inv2 = await c.query<{ d: string }>(
    "select to_char(issue_date, 'YYYY-MM-DD') as d from ar.invoice where id = $1",
    [x.invoiceId],
  );
  if (x.applyDate < receipt.receipt_date || x.applyDate < (inv2.rows[0]?.d ?? '')) {
    throw new ArError('an application cannot be dated before its receipt or invoice');
  }
  const share = settlementShare(amt, open, funcOpen, invoice.rate, fm);
  let realized = new Decimal(0);
  let atReceipt = share;
  if (receipt.currency !== fc) {
    const s = await settings(c, x.companyId);
    const fx = await c.query<{
      fx_gain_account_id: string | null;
      fx_loss_account_id: string | null;
    }>(
      'select fx_gain_account_id, fx_loss_account_id from ledger.company_settings where company_id = $1',
      [x.companyId],
    );
    // The application that empties the receipt takes exactly the on-account value left.
    atReceipt = amt.equals(rOpen) ? funcOnAccount : roundTo(amt.times(receipt.rate), fm);
    realized = atReceipt.minus(share);
    const rate = {
      value: new Decimal(receipt.rate).toFixed(),
      type: 'historical' as const,
      source: 'receipt',
      date: x.applyDate,
    };
    const lines: Parameters<typeof post>[1]['lines'] = [
      {
        accountId: s.ar_foreign_account_id,
        side: 'debit',
        amount: amt.toFixed(),
        currency: receipt.currency,
        rate,
        functionalAmount: atReceipt.toFixed(),
        partner: { type: 'customer', id: receipt.customer_id },
      },
      {
        accountId: s.ar_foreign_account_id,
        side: 'credit',
        amount: amt.toFixed(),
        currency: receipt.currency,
        rate,
        functionalAmount: share.toFixed(),
        partner: { type: 'customer', id: receipt.customer_id },
      },
    ];
    if (!realized.isZero()) {
      const acc = realized.isPositive()
        ? fx.rows[0]?.fx_gain_account_id
        : fx.rows[0]?.fx_loss_account_id;
      if (!acc) throw new PostingError('FX gain/loss accounts are not set');
      lines.push({
        accountId: acc,
        side: realized.isPositive() ? 'credit' : 'debit',
        amount: realized.abs().toFixed(),
        currency: fc,
      });
    }
    const entry = await post(
      c,
      {
        companyId: x.companyId,
        operationKey: x.operationKey,
        accountingDate: x.applyDate,
        source: { module: 'ar', docType: 'application', docId: x.receiptId },
        memo: 'Apply on-account receipt',
        lines,
      },
      by,
    );
    if (entry.replayed) throw new ArError('this application was already posted');
  }
  await c.query(
    `insert into ar.allocation (company_id, invoice_id, receipt_id, amount, amount_func_at_invoice, amount_func_at_receipt,
       applied_on, operation_key) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      x.companyId,
      x.invoiceId,
      x.receiptId,
      amt.toFixed(),
      share.toFixed(),
      atReceipt.toFixed(),
      x.applyDate,
      x.operationKey,
    ],
  );
  return { realizedFx: realized.toFixed() };
}

/**
 * Aging as of a date: open invoices by days past due, plus unapplied receipt money as negative
 * items, so the subledger equals the control accounts. Only settlements dated on or before asOf count.
 */
export async function aging(c: PoolClient, companyId: string, asOf: string) {
  const inv = await c.query<{
    id: string;
    doc_no: string;
    customer_id: string;
    currency: string;
    due_date: string;
    total: string;
    settled: string | null;
    minor_units: number;
  }>(
    `select i.id, i.doc_no, i.customer_id, i.currency, to_char(i.due_date, 'YYYY-MM-DD') as due_date, i.total, cu.minor_units,
            (select sum(a.amount) from ar.allocation a
              where a.invoice_id = i.id and a.applied_on <= $2::date) as settled
       from ar.invoice i join ledger.currency cu on cu.code = i.currency
      where i.company_id = $1 and i.doc_type <> 'credit_note' and i.issue_date <= $2::date`,
    [companyId, asOf],
  );
  const rec = await c.query<{
    id: string;
    doc_no: string;
    customer_id: string;
    currency: string;
    amount: string;
    applied: string | null;
    minor_units: number;
  }>(
    `select r.id, r.doc_no, r.customer_id, r.currency, r.amount, cu.minor_units,
            (select sum(a.amount) from ar.allocation a where a.receipt_id = r.id and a.applied_on <= $2::date) as applied
       from ar.receipt r join ledger.currency cu on cu.code = r.currency
      where r.company_id = $1 and r.receipt_date <= $2::date`,
    [companyId, asOf],
  );
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const items = inv.rows.map((x) => {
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
      kind: 'invoice' as const,
      id: x.id,
      docNo: Number(x.doc_no),
      customerId: x.customer_id,
      currency: x.currency,
      open: open.toFixed(x.minor_units),
      daysPastDue: Math.max(days, 0),
      bucket,
    };
  });
  const credits = rec.rows.map((x) => ({
    kind: 'unapplied_receipt' as const,
    id: x.id,
    docNo: Number(x.doc_no),
    customerId: x.customer_id,
    currency: x.currency,
    open: new Decimal(x.amount)
      .minus(x.applied ?? 0)
      .neg()
      .toFixed(x.minor_units),
    daysPastDue: 0,
    bucket: 'current',
  }));
  return [...items, ...credits].filter((x) => !new Decimal(x.open).isZero());
}

export const openingInvoiceInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  /** The document number in the old system (kept for reference and search). */
  sourceDocNo: z.string().min(1).max(60),
  issueDate: z.iso.date(),
  dueDate: z.iso.date().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** Historical rate of the original invoice (foreign currency), so later FX is right. */
  rate: rateIn.optional(),
  /** The amount still open, including VAT, in the invoice currency. */
  amount: money,
  /**
   * Its value in the functional currency at cutover, when the old system revalued it; otherwise
   * amount × original rate. Later FX is then measured from this value, never twice.
   */
  functionalAmount: money.optional(),
  /** The cutover date the balance posts on (default: the issue date). Aging uses the issue and due dates. */
  postingDate: z.iso.date().optional(),
  operationKey: z.string().min(1).max(200),
});

/**
 * An open customer invoice brought from the old system (T40): Dr AR (control, with the customer)
 * / Cr opening clearing. It is collected, applied and aged like any invoice; sales and VAT were
 * already in the old books, so nothing else posts.
 */
export async function issueOpeningInvoice(
  c: PoolClient,
  raw: z.input<typeof openingInvoiceInput>,
  by: string,
): Promise<IssuedDoc> {
  const x = openingInvoiceInput.parse(raw);
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const cust = await c.query<{ terms_days: number }>(
    'select terms_days from ar.customer where id = $1 and company_id = $2',
    [x.customerId, x.companyId],
  );
  if (!cust.rows[0]) throw new ArError('customer not found');
  if (x.currency !== fc && !x.rate && !x.functionalAmount)
    throw new ArError(`the original rate (or the functional amount) is required for ${x.currency}`);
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
  if (total.lte(0)) throw new ArError('the open amount must be positive');
  const clearing = await openingAccount(c, x.companyId);
  const fm = await minorUnits(c, fc);
  const totalFunc = x.functionalAmount
    ? roundTo(new Decimal(x.functionalAmount), fm)
    : roundTo(total.times(rate), fm);
  const rateObj =
    x.currency === fc
      ? undefined
      : { value: rate, type: 'spot' as const, source: 'document', date: x.issueDate };
  const docNo = await nextDocNo(c, x.companyId, 'ar.opening');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `ar.opening:${x.operationKey}`,
      accountingDate: x.postingDate ?? x.issueDate,
      source: { module: 'ar', docType: 'opening', docId: String(docNo) },
      memo: `Opening invoice ${x.sourceDocNo}`,
      lines: [
        {
          accountId: x.currency === fc ? s.ar_account_id : s.ar_foreign_account_id,
          side: 'debit',
          amount: total.toFixed(),
          currency: x.currency,
          rate: rateObj,
          partner: { type: 'customer', id: x.customerId },
        },
        { accountId: clearing, side: 'credit', amount: totalFunc.toFixed(), currency: fc },
      ],
    },
    by,
  );
  if (entry.replayed) throw new ArError('this operation was already posted');
  const due =
    x.dueDate ??
    (() => {
      const d = new Date(`${x.issueDate}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + (cust.rows[0]?.terms_days ?? 30));
      return d.toISOString().slice(0, 10);
    })();
  const inv = await c.query<{ id: string }>(
    `insert into ar.invoice (company_id, doc_type, doc_no, customer_id, issue_date, due_date, currency, rate, subtotal,
       vat_amount, total, total_func, journal_entry_id, created_by, source_doc_no)
     values ($1,'opening',$2,$3,$4,$5,$6,$7,$8,0,$8,$9,$10,$11,$12) returning id`,
    [
      x.companyId,
      docNo,
      x.customerId,
      x.issueDate,
      due,
      x.currency,
      rate,
      total.toFixed(),
      totalFunc.toFixed(),
      entry.id,
      by,
      x.sourceDocNo,
    ],
  );
  return {
    id: inv.rows[0]?.id as string,
    docNo,
    total: total.toFixed(),
    vat: '0',
    journalEntryId: entry.id,
  };
}

export const openingCreditInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  sourceDocNo: z.string().min(1).max(60),
  date: z.iso.date(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rate: rateIn.optional(),
  /** The customer's open credit (unapplied receipt, advance or credit balance), positive. */
  amount: money,
  operationKey: z.string().min(1).max(200),
});

/**
 * A customer's open credit from the old system (T40): Dr opening clearing / Cr AR (with the
 * customer), kept as an on-account receipt so it can be applied to invoices later.
 */
export async function recordOpeningCredit(
  c: PoolClient,
  raw: z.input<typeof openingCreditInput>,
  by: string,
): Promise<{ id: string; docNo: number }> {
  const x = openingCreditInput.parse(raw);
  const s = await settings(c, x.companyId);
  const fc = await functional(c, x.companyId);
  const cust = await c.query('select 1 from ar.customer where id = $1 and company_id = $2', [
    x.customerId,
    x.companyId,
  ]);
  if (!cust.rows[0]) throw new ArError('customer not found');
  if (x.currency !== fc && !x.rate)
    throw new ArError(`the original rate is required for ${x.currency}`);
  const rate = x.currency === fc ? '1' : (x.rate as string);
  const m = await minorUnits(c, x.currency);
  const fm = await minorUnits(c, fc);
  const total = roundTo(new Decimal(x.amount), m);
  if (total.lte(0)) throw new ArError('the credit must be positive');
  const totalFunc = roundTo(total.times(rate), fm);
  const clearing = await openingAccount(c, x.companyId);
  const docNo = await nextDocNo(c, x.companyId, 'ar.receipt');
  const entry = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `ar.opening-credit:${x.operationKey}`,
      accountingDate: x.date,
      source: { module: 'ar', docType: 'opening_credit', docId: String(docNo) },
      memo: `Opening credit ${x.sourceDocNo}`,
      lines: [
        { accountId: clearing, side: 'debit', amount: totalFunc.toFixed(), currency: fc },
        {
          accountId: x.currency === fc ? s.ar_account_id : s.ar_foreign_account_id,
          side: 'credit',
          amount: total.toFixed(),
          currency: x.currency,
          ...(x.currency === fc
            ? {}
            : { rate: { value: rate, type: 'spot' as const, source: 'document', date: x.date } }),
          partner: { type: 'customer', id: x.customerId },
        },
      ],
    },
    by,
  );
  if (entry.replayed) throw new ArError('this operation was already posted');
  const r = await c.query<{ id: string }>(
    `insert into ar.receipt (company_id, doc_no, customer_id, receipt_date, currency, rate, amount, bank_account_id, journal_entry_id, created_by, unallocated_func, payment_method)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'other') returning id`,
    [
      x.companyId,
      docNo,
      x.customerId,
      x.date,
      x.currency,
      rate,
      total.toFixed(),
      clearing,
      entry.id,
      by,
      totalFunc.toFixed(),
    ],
  );
  return { id: r.rows[0]?.id as string, docNo };
}
