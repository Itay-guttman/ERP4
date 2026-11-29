import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { canonicalJson } from '@erp4/kernel';
import { post, roundTo } from '@erp4/ledger';
import { addValue, lockPositions, moveBatch, positionFacts } from '@erp4/inventory';
import { recordBill } from '@erp4/ap';

/**
 * Purchasing (spec 6): PO -> goods receipt into stock (Dr inventory / Cr GRNI at the receipt rate)
 * -> vendor bill matched three ways (PO price, received quantity, billed quantity). Matching clears
 * GRNI at the received value; the difference (price and FX) goes to the price-variance account.
 */

export class PurchasingError extends Error {}

const qty = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const money = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const rateIn = z.string().regex(/^\d{1,10}(\.\d{1,10})?$/);
const hash = (x: unknown) => createHash('sha256').update(canonicalJson(x)).digest('hex');

async function fcOf(c: PoolClient, companyId: string): Promise<{ code: string; minor: number }> {
  const r = await c.query<{ functional_currency: string; minor_units: number }>(
    `select s.functional_currency, cu.minor_units from ledger.company_settings s join ledger.currency cu on cu.code = s.functional_currency where s.company_id = $1`,
    [companyId],
  );
  if (!r.rows[0]) throw new PurchasingError('company has no ledger settings');
  return { code: r.rows[0].functional_currency, minor: r.rows[0].minor_units };
}

async function settings(c: PoolClient, companyId: string) {
  const r = await c.query<{
    grni_account_id: string;
    price_variance_account_id: string;
    price_tolerance_pct: string;
  }>('select * from purch.settings where company_id = $1', [companyId]);
  if (!r.rows[0]) throw new PurchasingError('purchasing is not set up for this company');
  return r.rows[0];
}

async function nextNo(c: PoolClient, companyId: string, series: string): Promise<number> {
  await c.query(
    'insert into purch.doc_series (company_id, series) values ($1, $2) on conflict do nothing',
    [companyId, series],
  );
  const r = await c.query<{ n: string }>(
    'update purch.doc_series set next_no = next_no + 1 where company_id = $1 and series = $2 returning next_no - 1 as n',
    [companyId, series],
  );
  return Number(r.rows[0]?.n);
}

export async function setupPurchasing(
  c: PoolClient,
  companyId: string,
  a: { grni: string; priceVariance: string; tolerancePct?: string },
): Promise<void> {
  await c.query(
    'insert into purch.settings (company_id, grni_account_id, price_variance_account_id, price_tolerance_pct) values ($1,$2,$3,$4) on conflict (company_id) do nothing',
    [companyId, a.grni, a.priceVariance, a.tolerancePct ?? '5'],
  );
}

export const poInput = z.object({
  companyId: z.uuid(),
  vendorId: z.uuid(),
  poDate: z.iso.date(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  operationKey: z.string().min(1).max(100),
  lines: z
    .array(z.object({ itemId: z.uuid(), warehouseId: z.uuid(), qty, unitPrice: money }))
    .min(1)
    .max(500),
});

export async function createPO(
  c: PoolClient,
  raw: z.input<typeof poInput>,
  by: string,
): Promise<{ id: string; docNo: number; replayed: boolean }> {
  const x = poInput.parse(raw);
  const requestHash = hash(x);
  await c.query("select pg_advisory_xact_lock(hashtext('purch.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const prior = await c.query<{ id: string; doc_no: string; request_hash: string }>(
    'select id, doc_no, request_hash from purch.po where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new PurchasingError('operation key reused with a different purchase order');
    return { id: prior.rows[0].id, docNo: Number(prior.rows[0].doc_no), replayed: true };
  }
  const vendor = await c.query<{ currency: string }>(
    'select currency from ap.vendor where id = $1',
    [x.vendorId],
  );
  if (!vendor.rows[0]) throw new PurchasingError('vendor not found');
  const docNo = await nextNo(c, x.companyId, 'po');
  const po = await c.query<{ id: string }>(
    'insert into purch.po (company_id, doc_no, vendor_id, po_date, currency, operation_key, request_hash, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [x.companyId, docNo, x.vendorId, x.poDate, x.currency, x.operationKey, requestHash, by],
  );
  const id = po.rows[0]?.id as string;
  for (const [i, l] of x.lines.entries()) {
    await c.query(
      'insert into purch.po_line (po_id, company_id, line_no, item_id, warehouse_id, qty, unit_price) values ($1,$2,$3,$4,$5,$6,$7)',
      [id, x.companyId, i + 1, l.itemId, l.warehouseId, l.qty, l.unitPrice],
    );
  }
  return { id, docNo, replayed: false };
}

interface PoLine {
  last_receipt: string | null;
  id: string;
  po_id: string;
  item_id: string;
  warehouse_id: string;
  qty: string;
  unit_price: string;
  currency: string;
  vendor_id: string;
}

/** PO lines with quantities received and matched, locked for update by advisory lock per line. */
async function poLines(
  c: PoolClient,
  ids: string[],
): Promise<
  Map<
    string,
    PoLine & { received: Decimal; receivedValue: Decimal; matched: Decimal; matchedValue: Decimal }
  >
> {
  for (const id of [...ids].sort())
    await c.query("select pg_advisory_xact_lock(hashtext('purch.line:' || $1))", [id]);
  const r = await c.query<
    PoLine & {
      received: string | null;
      received_value: string | null;
      matched: string | null;
      matched_value: string | null;
    }
  >(
    `select l.id, l.po_id, l.item_id, l.warehouse_id, l.qty, l.unit_price, p.currency, p.vendor_id,
            (select sum(qty) from purch.receipt_line rl where rl.po_line_id = l.id) as received,
            (select sum(value_func) from purch.receipt_line rl where rl.po_line_id = l.id) as received_value,
            (select sum(qty) from purch.match m where m.po_line_id = l.id) as matched,
            (select sum(grni_value_func) from purch.match m where m.po_line_id = l.id) as matched_value,
            (select to_char(max(r.receipt_date), 'YYYY-MM-DD') from purch.receipt_line rl join purch.receipt r on r.id = rl.receipt_id where rl.po_line_id = l.id) as last_receipt
       from purch.po_line l join purch.po p on p.id = l.po_id where l.id = any ($1::uuid[])`,
    [ids],
  );
  return new Map(
    r.rows.map((x) => [
      x.id,
      {
        ...x,
        received: new Decimal(x.received ?? 0),
        receivedValue: new Decimal(x.received_value ?? 0),
        matched: new Decimal(x.matched ?? 0),
        matchedValue: new Decimal(x.matched_value ?? 0),
      },
    ]),
  );
}

export const receiptInput = z.object({
  companyId: z.uuid(),
  poId: z.uuid(),
  receiptDate: z.iso.date(),
  /** PO currency to functional at receipt; required when the PO is in a foreign currency. */
  rate: rateIn.optional(),
  operationKey: z.string().min(1).max(60),
  lines: z
    .array(z.object({ poLineId: z.uuid(), qty }))
    .min(1)
    .max(500),
});

/** Receives goods into stock at PO price x receipt rate: Dr inventory / Cr GRNI. */
export async function receiveGoods(
  c: PoolClient,
  raw: z.input<typeof receiptInput>,
  by: string,
): Promise<{ id: string; docNo: number; value: string; replayed: boolean }> {
  const x = receiptInput.parse(raw);
  const requestHash = hash(x);
  await c.query("select pg_advisory_xact_lock(hashtext('purch.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const prior = await c.query<{ id: string; doc_no: string; request_hash: string }>(
    'select id, doc_no, request_hash from purch.receipt where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new PurchasingError('operation key reused with a different receipt');
    const v = await c.query<{ s: string }>(
      'select sum(value_func) as s from purch.receipt_line where receipt_id = $1',
      [prior.rows[0].id],
    );
    return {
      id: prior.rows[0].id,
      docNo: Number(prior.rows[0].doc_no),
      value: new Decimal(v.rows[0]?.s ?? 0).toFixed(),
      replayed: true,
    };
  }
  const s = await settings(c, x.companyId);
  const fc = await fcOf(c, x.companyId);
  const lines = await poLines(
    c,
    x.lines.map((l) => l.poLineId),
  );
  const po = await c.query<{ currency: string; po_date: string }>(
    "select currency, to_char(po_date, 'YYYY-MM-DD') as po_date from purch.po where id = $1",
    [x.poId],
  );
  const currency = po.rows[0]?.currency;
  if (!currency) throw new PurchasingError('purchase order not found');
  if (x.receiptDate < (po.rows[0]?.po_date ?? ''))
    throw new PurchasingError('a receipt cannot be dated before its order');
  if (currency !== fc.code && !x.rate)
    throw new PurchasingError(`an exchange rate is required for ${currency}`);
  const rate = currency === fc.code ? '1' : (x.rate as string);
  const perLine = new Map<string, Decimal>();
  for (const l of x.lines)
    perLine.set(l.poLineId, (perLine.get(l.poLineId) ?? new Decimal(0)).plus(l.qty));
  const moves = [];
  const recLines: { poLineId: string; qty: Decimal; value: Decimal }[] = [];
  for (const [poLineId, q] of perLine) {
    const line = lines.get(poLineId);
    if (!line || line.po_id !== x.poId)
      throw new PurchasingError('the line is not on this purchase order');
    if (line.received.plus(q).greaterThan(line.qty))
      throw new PurchasingError(
        `receiving more than ordered on a line (${line.qty} ordered, ${line.received.toFixed()} received)`,
      );
    const value = roundTo(q.times(line.unit_price).times(rate), fc.minor);
    recLines.push({ poLineId, qty: q, value });
    moves.push({
      direction: 'in' as const,
      companyId: x.companyId,
      itemId: line.item_id,
      warehouseId: line.warehouse_id,
      qty: q.toFixed(),
      value: value.toFixed(),
      date: x.receiptDate,
      source: { module: 'purchasing', docType: 'receipt', docId: x.operationKey },
      operationKey: `rcv:${x.operationKey}:${poLineId}`,
      offsetAccountId: s.grni_account_id,
    });
  }
  // Stock first (positions, then the journal series), as inventory requires.
  await moveBatch(c, moves, by);
  const docNo = await nextNo(c, x.companyId, 'receipt');
  const r = await c.query<{ id: string }>(
    'insert into purch.receipt (company_id, doc_no, po_id, receipt_date, rate, operation_key, request_hash, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [x.companyId, docNo, x.poId, x.receiptDate, rate, x.operationKey, requestHash, by],
  );
  const id = r.rows[0]?.id as string;
  for (const l of recLines) {
    await c.query(
      'insert into purch.receipt_line (receipt_id, company_id, po_line_id, qty, value_func) values ($1,$2,$3,$4,$5)',
      [id, x.companyId, l.poLineId, l.qty.toFixed(), l.value.toFixed()],
    );
  }
  return {
    id,
    docNo,
    value: recLines.reduce((t, l) => t.plus(l.value), new Decimal(0)).toFixed(),
    replayed: false,
  };
}

export const matchInput = z.object({
  companyId: z.uuid(),
  vendorId: z.uuid(),
  vendorInvoiceNo: z.string().min(1).max(60),
  billDate: z.iso.date(),
  rate: rateIn.optional(),
  allocationNumber: z
    .string()
    .regex(/^\d{9,30}$/)
    .optional(),
  taxCode: z.string().min(1).max(20).default('VAT'),
  operationKey: z.string().min(1).max(100),
  matches: z
    .array(z.object({ poLineId: z.uuid(), qty, unitPrice: money }))
    .min(1)
    .max(500),
});

/**
 * Records a vendor bill matched to PO lines. Refuses billing more than was received, and prices
 * outside the tolerance. Clears GRNI at the received value; the rest is price/FX variance.
 */
export async function matchBill(
  c: PoolClient,
  raw: z.input<typeof matchInput>,
  by: string,
): Promise<{ billId: string; variance: string; replayed: boolean }> {
  const x = matchInput.parse(raw);
  // A retry of a bill that was already matched replays it.
  await c.query("select pg_advisory_xact_lock(hashtext('purch.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const requestHash = hash(x);
  const done = await c.query<{ id: string; request_hash: string }>(
    'select bill_id as id, request_hash from purch.bill_match where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (done.rows[0] && done.rows[0].request_hash !== requestHash) {
    throw new PurchasingError('operation key reused with a different bill');
  }
  if (done.rows[0]) {
    const v = await c.query<{ s: string | null }>(
      'select sum(bill_value_func - grni_value_func) as s from purch.match where bill_id = $1',
      [done.rows[0].id],
    );
    return {
      billId: done.rows[0].id,
      variance: new Decimal(v.rows[0]?.s ?? 0).toFixed(),
      replayed: true,
    };
  }
  const s = await settings(c, x.companyId);
  const fc = await fcOf(c, x.companyId);
  const lines = await poLines(
    c,
    x.matches.map((m) => m.poLineId),
  );
  const perLine = new Map<string, { qty: Decimal; unitPrice: string }>();
  for (const m of x.matches) {
    const prev = perLine.get(m.poLineId);
    if (prev && prev.unitPrice !== m.unitPrice)
      throw new PurchasingError('one price per PO line per bill');
    perLine.set(m.poLineId, {
      qty: (prev?.qty ?? new Decimal(0)).plus(m.qty),
      unitPrice: m.unitPrice,
    });
  }
  let currency: string | null = null;
  const plan: {
    poLineId: string;
    qty: Decimal;
    unitPrice: string;
    amount: Decimal;
    grni: Decimal;
  }[] = [];
  for (const [poLineId, m] of perLine) {
    const line = lines.get(poLineId);
    if (!line) throw new PurchasingError('PO line not found');
    if (line.vendor_id !== x.vendorId)
      throw new PurchasingError("the PO line belongs to another vendor's order");
    if (currency && currency !== line.currency) throw new PurchasingError('one currency per bill');
    currency = line.currency;
    const open = line.received.minus(line.matched);
    if (line.last_receipt && x.billDate < line.last_receipt)
      throw new PurchasingError(
        `the bill is dated before the receipt it matches (${line.last_receipt})`,
      );
    if (m.qty.greaterThan(open))
      throw new PurchasingError(
        `billing more than was received on a line (${open.toFixed()} open to bill)`,
      );
    const po = new Decimal(line.unit_price);
    // A zero-price PO line only matches a zero-price bill line.
    if (po.isZero() && !new Decimal(m.unitPrice).isZero())
      throw new PurchasingError('the PO line is free of charge; the bill must be too');
    const diffPct = po.isZero()
      ? new Decimal(0)
      : new Decimal(m.unitPrice).minus(po).abs().dividedBy(po).times(100);
    if (diffPct.greaterThan(s.price_tolerance_pct))
      throw new PurchasingError(
        `price differs from the PO by ${diffPct.toFixed(2)}% (tolerance ${new Decimal(s.price_tolerance_pct).toFixed()}%)`,
      );
    // GRNI value of this quantity at receipt; the match that bills the last received unit takes what is left.
    // Average over the receipts still open to bill (not over everything ever received).
    const openValue = line.receivedValue.minus(line.matchedValue);
    const grni = m.qty.equals(open)
      ? openValue
      : roundTo(openValue.dividedBy(open).times(m.qty), fc.minor);
    if (grni.isNegative() || grni.greaterThan(openValue))
      throw new PurchasingError('GRNI value out of range for this line');
    plan.push({ poLineId, qty: m.qty, unitPrice: m.unitPrice, amount: new Decimal(0), grni });
  }
  const cm = await c.query<{ minor_units: number }>(
    'select minor_units from ledger.currency where code = $1',
    [currency],
  );
  const minor = cm.rows[0]?.minor_units ?? 2;
  for (const p of plan) p.amount = roundTo(p.qty.times(p.unitPrice), minor);
  const bill = await recordBill(
    c,
    {
      companyId: x.companyId,
      vendorId: x.vendorId,
      vendorInvoiceNo: x.vendorInvoiceNo,
      billDate: x.billDate,
      currency: currency as string,
      ...(x.rate ? { rate: x.rate } : {}),
      ...(x.allocationNumber ? { allocationNumber: x.allocationNumber } : {}),
      operationKey: x.operationKey,
      lines: plan.map((p) => ({
        description: `PO line ${p.poLineId.slice(0, 8)}`,
        expenseAccountId: s.grni_account_id,
        amount: p.amount.toFixed(),
        taxCode: x.taxCode,
      })),
    },
    by,
  );
  if (bill.replayed) {
    // An AP bill recorded outside purchasing cannot be adopted as a matched bill.
    throw new PurchasingError('a bill with this key was recorded without a PO match');
  }
  await c.query(
    'insert into purch.bill_match (bill_id, company_id, operation_key, request_hash) values ($1,$2,$3,$4)',
    [bill.id, x.companyId, x.operationKey, requestHash],
  );
  const rate = currency === fc.code ? '1' : (x.rate as string);
  let variance = new Decimal(0);
  for (const p of plan) {
    const billFunc = roundTo(p.amount.times(rate), fc.minor);
    variance = variance.plus(billFunc.minus(p.grni));
    await c.query(
      'insert into purch.match (company_id, bill_id, po_line_id, qty, grni_value_func, bill_value_func) values ($1,$2,$3,$4,$5,$6)',
      [x.companyId, bill.id, p.poLineId, p.qty.toFixed(), p.grni.toFixed(), billFunc.toFixed()],
    );
  }
  if (!variance.isZero()) {
    // The bill debited GRNI at the billed value; move the difference from GRNI to price variance.
    await post(
      c,
      {
        companyId: x.companyId,
        operationKey: `purch.variance:${x.operationKey}`,
        accountingDate: x.billDate,
        source: { module: 'purchasing', docType: 'price_variance', docId: bill.id },
        memo: 'Purchase price / FX variance',
        lines: [
          {
            accountId: s.price_variance_account_id,
            side: variance.isPositive() ? 'debit' : 'credit',
            amount: variance.abs().toFixed(),
            currency: fc.code,
          },
          {
            accountId: s.grni_account_id,
            side: variance.isPositive() ? 'credit' : 'debit',
            amount: variance.abs().toFixed(),
            currency: fc.code,
          },
        ],
      },
      by,
    );
  }
  return { billId: bill.id, variance: variance.toFixed(), replayed: false };
}

export const landedCostInput = z.object({
  companyId: z.uuid(),
  receiptIds: z.array(z.uuid()).min(1).max(100),
  /** Total cost in functional currency (freight, customs, insurance), already billed to the clearing account. */
  amount: money,
  costDate: z.iso.date(),
  clearingAccountId: z.uuid(),
  operationKey: z.string().min(1).max(50),
});

/**
 * Allocates a landed cost to receipt lines by value (ADR-0008). Per item and warehouse, the share
 * matching stock still on hand raises inventory value (Dr inventory / Cr clearing); the share for
 * goods already sold goes to COGS (Dr COGS / Cr clearing). The largest line takes the rounding remainder.
 * "On hand" is the position's quantity, capped at the quantity these receipts brought in. Stock that
 * left by transfer or assembly since the receipts is still owned, so such a cost is refused.
 */
export async function applyLandedCost(
  c: PoolClient,
  raw: z.input<typeof landedCostInput>,
  by: string,
): Promise<{ id: string; toInventory: string; toCogs: string; replayed: boolean }> {
  const parsed = landedCostInput.parse(raw);
  const x = {
    ...parsed,
    receiptIds: [...new Set(parsed.receiptIds.map((r) => r.toLowerCase()))].sort(),
  };
  const requestHash = hash({ ...x, amount: new Decimal(x.amount).toFixed() });
  await c.query("select pg_advisory_xact_lock(hashtext('purch.op:' || $1 || ':' || $2))", [
    x.companyId,
    x.operationKey,
  ]);
  const prior = await c.query<{
    id: string;
    to_inventory: string;
    to_cogs: string;
    request_hash: string;
  }>(
    'select id, to_inventory, to_cogs, request_hash from purch.landed_cost where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new PurchasingError('operation key reused with a different landed cost');
    return {
      id: prior.rows[0].id,
      toInventory: new Decimal(prior.rows[0].to_inventory).toFixed(),
      toCogs: new Decimal(prior.rows[0].to_cogs).toFixed(),
      replayed: true,
    };
  }
  const fc = await fcOf(c, x.companyId);
  const amount = new Decimal(x.amount);
  if (amount.lte(0)) throw new PurchasingError('the landed cost amount must be positive');
  if (!roundTo(amount, fc.minor).equals(amount))
    throw new PurchasingError(`${fc.code} amounts have ${fc.minor} decimal places`);
  const cogs = await c.query<{ cogs_account_id: string }>(
    'select cogs_account_id from sales.settings where company_id = $1',
    [x.companyId],
  );
  const cogsAccount = cogs.rows[0]?.cogs_account_id;
  if (!cogsAccount)
    throw new PurchasingError('set up sales (COGS account) before applying landed costs');
  const found = await c.query<{ id: string; receipt_date: string }>(
    "select id, to_char(receipt_date, 'YYYY-MM-DD') as receipt_date from purch.receipt where company_id = $1 and id = any ($2::uuid[])",
    [x.companyId, x.receiptIds],
  );
  if (found.rows.length !== x.receiptIds.length) throw new PurchasingError('receipt not found');
  const lines = await c.query<{
    id: string;
    receipt_id: string;
    item_id: string;
    warehouse_id: string;
    qty: string;
    value_func: string;
  }>(
    `select rl.id, rl.receipt_id, l.item_id, l.warehouse_id, rl.qty, rl.value_func
       from purch.receipt_line rl join purch.po_line l on l.id = rl.po_line_id
      where rl.receipt_id = any ($1::uuid[]) and rl.company_id = $2 order by rl.id`,
    [x.receiptIds, x.companyId],
  );
  const firstReceipt = found.rows.map((r) => r.receipt_date).sort()[0] as string;
  if (found.rows.some((r) => x.costDate < r.receipt_date))
    throw new PurchasingError('a landed cost cannot be dated before its receipts');
  const totalValue = lines.rows.reduce((t, l) => t.plus(l.value_func), new Decimal(0));
  if (totalValue.isZero()) throw new PurchasingError('the receipts have no value to allocate by');

  // Allocation by value; the rounding remainder goes to the line with the largest value.
  const alloc = lines.rows.map((l) =>
    roundTo(amount.times(l.value_func).dividedBy(totalValue), fc.minor),
  );
  let largest = 0;
  lines.rows.forEach((l, i) => {
    if (new Decimal(l.value_func).gt(lines.rows[largest]?.value_func ?? 0)) largest = i;
  });
  alloc[largest] = (alloc[largest] as Decimal).plus(
    amount.minus(alloc.reduce((t, a) => t.plus(a), new Decimal(0))),
  );
  if (alloc.some((a) => a.isNeg()))
    throw new PurchasingError('the amount is too small to allocate');

  // Lock every position first (inventory's lock-order rule), then read their facts.
  const pairs = [
    ...new Map(
      lines.rows.map((l) => [
        `${l.item_id}|${l.warehouse_id}`,
        { itemId: l.item_id, warehouseId: l.warehouse_id },
      ]),
    ).values(),
  ];
  await lockPositions(c, x.companyId, pairs);
  const facts = await positionFacts(c, x.companyId, pairs, firstReceipt);
  const posKey = (l: { item_id: string; warehouse_id: string }) => `${l.item_id}|${l.warehouse_id}`;
  const fraction = new Map<string, Decimal>();
  for (const [k, f] of facts) {
    if (f.lastDate && x.costDate < f.lastDate)
      throw new PurchasingError(
        `a landed cost cannot be dated before the last stock move (${f.lastDate})`,
      );
    if (new Decimal(f.movedAwaySince).gt(0))
      throw new PurchasingError(
        'some of this stock was transferred or assembled since it was received; apply the landed cost before moving it',
      );
    const received = lines.rows
      .filter((l) => posKey(l) === k)
      .reduce((t, l) => t.plus(l.qty), new Decimal(0));
    fraction.set(k, Decimal.min(new Decimal(f.qty), received).dividedBy(received));
  }
  const plan = lines.rows.map((l, i) => {
    const allocated = alloc[i] as Decimal;
    return {
      lineId: l.id,
      key: posKey(l),
      itemId: l.item_id,
      warehouseId: l.warehouse_id,
      allocated,
      toInventory: roundTo(allocated.times(fraction.get(posKey(l)) as Decimal), fc.minor),
    };
  });
  const toInv = plan.reduce((t, p) => t.plus(p.toInventory), new Decimal(0));
  const toCogs = amount.minus(toInv);

  const lc = await c.query<{ id: string }>(
    `insert into purch.landed_cost (company_id, cost_date, amount, clearing_account_id, to_inventory, to_cogs, operation_key, request_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [
      x.companyId,
      x.costDate,
      amount.toFixed(),
      x.clearingAccountId,
      toInv.toFixed(),
      toCogs.toFixed(),
      x.operationKey,
      requestHash,
      by,
    ],
  );
  const id = lc.rows[0]?.id as string;
  const source = { module: 'purchasing', docType: 'landed_cost', docId: id };
  for (const p of plan) {
    await c.query(
      'insert into purch.landed_cost_line (landed_cost_id, company_id, receipt_line_id, allocated, to_inventory) values ($1,$2,$3,$4,$5)',
      [id, x.companyId, p.lineId, p.allocated.toFixed(), p.toInventory.toFixed()],
    );
  }
  // One value adjustment per position, in lock order.
  for (const pair of [...pairs].sort((a, b) =>
    a.itemId === b.itemId ? (a.warehouseId < b.warehouseId ? -1 : 1) : a.itemId < b.itemId ? -1 : 1,
  )) {
    const k = `${pair.itemId}|${pair.warehouseId}`;
    const value = plan
      .filter((p) => p.key === k)
      .reduce((t, p) => t.plus(p.toInventory), new Decimal(0));
    if (value.isZero()) continue;
    await addValue(
      c,
      {
        companyId: x.companyId,
        itemId: pair.itemId,
        warehouseId: pair.warehouseId,
        value: value.toFixed(),
        date: x.costDate,
        source,
        operationKey: `purch.lc:${x.operationKey}`,
        offsetAccountId: x.clearingAccountId,
      },
      by,
    );
  }
  if (!toCogs.isZero()) {
    await post(
      c,
      {
        companyId: x.companyId,
        operationKey: `purch.lc-cogs:${x.operationKey}`,
        accountingDate: x.costDate,
        source,
        memo: 'Landed cost on goods already sold',
        lines: [
          { accountId: cogsAccount, side: 'debit', amount: toCogs.toFixed(), currency: fc.code },
          {
            accountId: x.clearingAccountId,
            side: 'credit',
            amount: toCogs.toFixed(),
            currency: fc.code,
          },
        ],
      },
      by,
    );
  }
  return { id, toInventory: toInv.toFixed(), toCogs: toCogs.toFixed(), replayed: false };
}
