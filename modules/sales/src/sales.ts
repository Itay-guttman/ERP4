import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { canonicalJson } from '@erp4/kernel';
import { moveBatch } from '@erp4/inventory';
import { issueInvoice } from '@erp4/ar';

/**
 * Sales orders (spec 6): order -> delivery (stock out at moving average, Dr COGS / Cr inventory)
 * -> tax invoice from delivered quantities. Built on the hardened patterns: per-line advisory
 * locks in a fixed order, stock moves before any other posting, request-hash replays,
 * one sales document per transaction.
 */

export class SalesError extends Error {}

const qty = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const money = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const hash = (x: unknown) => createHash('sha256').update(canonicalJson(x)).digest('hex');

async function nextNo(c: PoolClient, companyId: string, series: string): Promise<number> {
  await c.query(
    'insert into sales.doc_series (company_id, series) values ($1, $2) on conflict do nothing',
    [companyId, series],
  );
  const r = await c.query<{ n: string }>(
    'update sales.doc_series set next_no = next_no + 1 where company_id = $1 and series = $2 returning next_no - 1 as n',
    [companyId, series],
  );
  return Number(r.rows[0]?.n);
}

async function opLock(c: PoolClient, companyId: string, key: string): Promise<void> {
  await c.query("select pg_advisory_xact_lock(hashtext('sales.op:' || $1 || ':' || $2))", [
    companyId,
    key,
  ]);
}

export async function setupSales(
  c: PoolClient,
  companyId: string,
  a: { cogs: string },
): Promise<void> {
  await c.query(
    'insert into sales.settings (company_id, cogs_account_id) values ($1,$2) on conflict (company_id) do nothing',
    [companyId, a.cogs],
  );
}

export const soInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  soDate: z.iso.date(),
  operationKey: z.string().min(1).max(100),
  lines: z
    .array(
      z.object({
        itemId: z.uuid(),
        warehouseId: z.uuid(),
        qty,
        unitPrice: money,
        taxCode: z.string().min(1).max(20).default('VAT'),
      }),
    )
    .min(1)
    .max(500),
});

export async function createSO(
  c: PoolClient,
  raw: z.input<typeof soInput>,
  by: string,
): Promise<{ id: string; docNo: number; replayed: boolean }> {
  const x = soInput.parse(raw);
  const requestHash = hash(x);
  await opLock(c, x.companyId, x.operationKey);
  const prior = await c.query<{ id: string; doc_no: string; request_hash: string }>(
    'select id, doc_no, request_hash from sales.so where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new SalesError('operation key reused with a different sales order');
    return { id: prior.rows[0].id, docNo: Number(prior.rows[0].doc_no), replayed: true };
  }
  const cust = await c.query<{ currency: string }>(
    'select currency from ar.customer where id = $1 and company_id = $2',
    [x.customerId, x.companyId],
  );
  if (!cust.rows[0]) throw new SalesError('customer not found');
  const kinds = await c.query<{ id: string; kind: string }>(
    'select id, kind from inv.item where id = any ($1::uuid[]) and company_id = $2',
    [x.lines.map((l) => l.itemId), x.companyId],
  );
  for (const l of x.lines) {
    const k = kinds.rows.find((r) => r.id === l.itemId)?.kind;
    if (!k) throw new SalesError('item not found');
    if (k === 'service')
      throw new SalesError('only stocked items (stock or kit) can be ordered for delivery for now');
  }
  const docNo = await nextNo(c, x.companyId, 'so');
  const so = await c.query<{ id: string }>(
    'insert into sales.so (company_id, doc_no, customer_id, so_date, currency, operation_key, request_hash, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [
      x.companyId,
      docNo,
      x.customerId,
      x.soDate,
      cust.rows[0].currency,
      x.operationKey,
      requestHash,
      by,
    ],
  );
  const id = so.rows[0]?.id as string;
  for (const [i, l] of x.lines.entries()) {
    await c.query(
      'insert into sales.so_line (so_id, company_id, line_no, item_id, warehouse_id, qty, unit_price, tax_code) values ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, x.companyId, i + 1, l.itemId, l.warehouseId, l.qty, l.unitPrice, l.taxCode],
    );
  }
  return { id, docNo, replayed: false };
}

interface SoLine {
  id: string;
  so_id: string;
  item_id: string;
  warehouse_id: string;
  qty: string;
  unit_price: string;
  tax_code: string;
  customer_id: string;
  currency: string;
  so_date: string;
  sku: string;
  name_en: string;
  delivered: Decimal;
  invoiced: Decimal;
  lastDelivery: string | null;
}

async function soLines(
  c: PoolClient,
  companyId: string,
  ids: string[],
): Promise<Map<string, SoLine>> {
  for (const id of [...new Set(ids)].sort())
    await c.query("select pg_advisory_xact_lock(hashtext('sales.line:' || $1))", [id]);
  const r = await c.query<
    Omit<SoLine, 'delivered' | 'invoiced' | 'lastDelivery'> & {
      delivered: string | null;
      invoiced: string | null;
      last_delivery: string | null;
    }
  >(
    `select l.id, l.so_id, l.item_id, l.warehouse_id, l.qty, l.unit_price, l.tax_code, s.customer_id, s.currency,
            to_char(s.so_date, 'YYYY-MM-DD') as so_date, i.sku, i.name_en,
            (select sum(qty) from sales.delivery_line dl where dl.so_line_id = l.id) as delivered,
            (select sum(qty) from sales.invoice_link il where il.so_line_id = l.id) as invoiced,
            (select to_char(max(d.delivery_date), 'YYYY-MM-DD') from sales.delivery_line dl join sales.delivery d on d.id = dl.delivery_id where dl.so_line_id = l.id) as last_delivery
       from sales.so_line l join sales.so s on s.id = l.so_id join inv.item i on i.id = l.item_id
      where l.id = any ($1::uuid[]) and l.company_id = $2`,
    [ids, companyId],
  );
  return new Map(
    r.rows.map((x) => [
      x.id,
      {
        ...x,
        delivered: new Decimal(x.delivered ?? 0),
        invoiced: new Decimal(x.invoiced ?? 0),
        lastDelivery: x.last_delivery,
      },
    ]),
  );
}

export const cancelSOInput = z.object({
  companyId: z.uuid(),
  soId: z.uuid(),
  reason: z.string().max(500).optional(),
});

/** Cancels a sales order nothing was delivered from (its lines stay for history). */
export async function cancelSO(
  c: PoolClient,
  raw: z.input<typeof cancelSOInput>,
  by: string,
): Promise<{ id: string; cancelled: true; replayed: boolean }> {
  const x = cancelSOInput.parse(raw);
  const r = await c.query<{ cancelled_at: Date | null }>(
    'select cancelled_at from sales.so where id = $1 and company_id = $2 for update',
    [x.soId, x.companyId],
  );
  const so = r.rows[0];
  if (!so) throw new SalesError('sales order not found');
  if (so.cancelled_at) return { id: x.soId, cancelled: true, replayed: true };
  const d = await c.query(
    `select 1 from sales.delivery_line dl join sales.so_line l on l.id = dl.so_line_id
      where l.so_id = $1 limit 1`,
    [x.soId],
  );
  if (d.rowCount)
    throw new SalesError('goods were delivered from this order; it cannot be cancelled');
  await c.query(
    'update sales.so set cancelled_at = now(), cancelled_by = $3, cancel_reason = $4 where id = $1 and company_id = $2',
    [x.soId, x.companyId, by, x.reason ?? null],
  );
  return { id: x.soId, cancelled: true, replayed: false };
}

export const deliveryInput = z.object({
  companyId: z.uuid(),
  soId: z.uuid(),
  deliveryDate: z.iso.date(),
  // Inventory move keys add the line id (about 40 characters); inventory caps keys at 100.
  operationKey: z.string().min(1).max(55),
  lines: z
    .array(z.object({ soLineId: z.uuid(), qty }))
    .min(1)
    .max(500),
});

/** Delivers goods: stock out at moving average, Dr COGS / Cr inventory. */
export async function deliver(
  c: PoolClient,
  raw: z.input<typeof deliveryInput>,
  by: string,
): Promise<{ id: string; docNo: number; cost: string; replayed: boolean }> {
  const x = deliveryInput.parse(raw);
  const requestHash = hash(x);
  await opLock(c, x.companyId, x.operationKey);
  const prior = await c.query<{ id: string; doc_no: string; request_hash: string }>(
    'select id, doc_no, request_hash from sales.delivery where company_id = $1 and operation_key = $2',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new SalesError('operation key reused with a different delivery');
    const v = await c.query<{ s: string }>(
      'select sum(cost_func) as s from sales.delivery_line where delivery_id = $1',
      [prior.rows[0].id],
    );
    return {
      id: prior.rows[0].id,
      docNo: Number(prior.rows[0].doc_no),
      cost: new Decimal(v.rows[0]?.s ?? 0).toFixed(),
      replayed: true,
    };
  }
  const st = await c.query<{ cogs_account_id: string }>(
    'select cogs_account_id from sales.settings where company_id = $1',
    [x.companyId],
  );
  const cogs = st.rows[0]?.cogs_account_id;
  if (!cogs) throw new SalesError('sales is not set up for this company');
  const lines = await soLines(
    c,
    x.companyId,
    x.lines.map((l) => l.soLineId),
  );
  const perLine = new Map<string, Decimal>();
  for (const l of x.lines)
    perLine.set(l.soLineId, (perLine.get(l.soLineId) ?? new Decimal(0)).plus(l.qty));
  const so = await c.query<{ cancelled_at: Date | null }>(
    'select cancelled_at from sales.so where id = $1 and company_id = $2',
    [x.soId, x.companyId],
  );
  if (so.rows[0]?.cancelled_at) throw new SalesError('the sales order is cancelled');
  const moves = [];
  for (const [soLineId, q] of perLine) {
    const line = lines.get(soLineId);
    if (!line || line.so_id !== x.soId) throw new SalesError('the line is not on this sales order');
    if (x.deliveryDate < line.so_date)
      throw new SalesError('a delivery cannot be dated before its order');
    if (line.delivered.plus(q).greaterThan(line.qty))
      throw new SalesError(
        `delivering more than ordered (${line.qty} ordered, ${line.delivered.toFixed()} delivered)`,
      );
    moves.push({
      direction: 'out' as const,
      companyId: x.companyId,
      itemId: line.item_id,
      warehouseId: line.warehouse_id,
      qty: q.toFixed(),
      date: x.deliveryDate,
      source: { module: 'sales', docType: 'delivery', docId: x.operationKey },
      operationKey: `dlv:${x.operationKey}:${soLineId}`,
      offsetAccountId: cogs,
    });
  }
  // Stock first (positions, then the journal series), as inventory requires.
  const results = await moveBatch(c, moves, by);
  const docNo = await nextNo(c, x.companyId, 'delivery');
  const d = await c.query<{ id: string }>(
    'insert into sales.delivery (company_id, doc_no, so_id, delivery_date, operation_key, request_hash, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning id',
    [x.companyId, docNo, x.soId, x.deliveryDate, x.operationKey, requestHash, by],
  );
  const id = d.rows[0]?.id as string;
  let cost = new Decimal(0);
  for (const [i, [soLineId, q]] of [...perLine].entries()) {
    const res = results[i];
    if (!res) throw new SalesError('missing stock move result');
    const value = new Decimal(res.value);
    cost = cost.plus(value);
    await c.query(
      'insert into sales.delivery_line (delivery_id, company_id, so_line_id, qty, cost_func) values ($1,$2,$3,$4,$5)',
      [id, x.companyId, soLineId, q.toFixed(), value.toFixed()],
    );
  }
  return { id, docNo, cost: cost.toFixed(), replayed: false };
}

export const invoiceFromDeliveryInput = z.object({
  companyId: z.uuid(),
  issueDate: z.iso.date(),
  /** Exchange rate for a foreign-currency order, at the invoice date. */
  rate: z
    .string()
    .regex(/^\d{1,10}(\.\d{1,10})?$/)
    .optional(),
  operationKey: z.string().min(1).max(100),
  lines: z
    .array(z.object({ soLineId: z.uuid(), qty }))
    .min(1)
    .max(500),
});

/** Issues a tax invoice for delivered, not yet invoiced quantities (one customer and currency). */
export async function invoiceDeliveries(
  c: PoolClient,
  raw: z.input<typeof invoiceFromDeliveryInput>,
  by: string,
): Promise<{ invoiceId: string; docNo: number; total: string; replayed: boolean }> {
  const x = invoiceFromDeliveryInput.parse(raw);
  const requestHash = hash(x);
  await opLock(c, x.companyId, x.operationKey);
  const prior = await c.query<{ invoice_id: string; request_hash: string }>(
    'select invoice_id, request_hash from sales.invoice_link where company_id = $1 and operation_key = $2 limit 1',
    [x.companyId, x.operationKey],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new SalesError('operation key reused with a different invoice');
    const inv = await c.query<{ doc_no: string; total: string }>(
      'select doc_no, total from ar.invoice where id = $1',
      [prior.rows[0].invoice_id],
    );
    return {
      invoiceId: prior.rows[0].invoice_id,
      docNo: Number(inv.rows[0]?.doc_no),
      total: new Decimal(inv.rows[0]?.total ?? 0).toFixed(),
      replayed: true,
    };
  }
  const lines = await soLines(
    c,
    x.companyId,
    x.lines.map((l) => l.soLineId),
  );
  const perLine = new Map<string, Decimal>();
  for (const l of x.lines)
    perLine.set(l.soLineId, (perLine.get(l.soLineId) ?? new Decimal(0)).plus(l.qty));
  let customer: string | null = null;
  let currency: string | null = null;
  const invLines = [];
  for (const [soLineId, q] of perLine) {
    const line = lines.get(soLineId);
    if (!line) throw new SalesError('sales order line not found');
    if (customer && customer !== line.customer_id) throw new SalesError('one customer per invoice');
    if (currency && currency !== line.currency) throw new SalesError('one currency per invoice');
    customer = line.customer_id;
    currency = line.currency;
    if (line.invoiced.plus(q).greaterThan(line.delivered))
      throw new SalesError(
        `invoicing more than was delivered (${line.delivered.minus(line.invoiced).toFixed()} open to invoice)`,
      );
    if (line.lastDelivery && x.issueDate < line.lastDelivery)
      throw new SalesError(`the invoice is dated before the delivery (${line.lastDelivery})`);
    invLines.push({
      description: `${line.sku} ${line.name_en}`,
      quantity: q.toFixed(),
      unitPrice: new Decimal(line.unit_price).toFixed(),
      taxCode: line.tax_code,
    });
  }
  const inv = await issueInvoice(
    c,
    {
      companyId: x.companyId,
      customerId: customer as string,
      issueDate: x.issueDate,
      currency: currency as string,
      ...(x.rate ? { rate: x.rate } : {}),
      operationKey: `so-inv:${x.operationKey}`,
      lines: invLines,
    },
    by,
  );
  for (const [soLineId, q] of perLine) {
    await c.query(
      'insert into sales.invoice_link (company_id, invoice_id, so_line_id, qty, operation_key, request_hash) values ($1,$2,$3,$4,$5,$6)',
      [x.companyId, inv.id, soLineId, q.toFixed(), x.operationKey, requestHash],
    );
  }
  return { invoiceId: inv.id, docNo: inv.docNo, total: inv.total, replayed: false };
}
