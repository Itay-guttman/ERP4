import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { canonicalJson } from '@erp4/kernel';
import { openingAccount, post, roundTo } from '@erp4/ledger';

/**
 * Inventory (spec 6): an append-only movement ledger at moving average per item and warehouse,
 * posted to the GL at move time. Stock never goes negative; the move that empties a position
 * takes exactly its remaining value, so valuation always equals the GL inventory account.
 *
 * Rules learned in review:
 * - every move except a transfer posts to the GL (an offset account is required);
 * - the same operation key with a different request is a conflict, never a silent replay;
 * - a document that moves several positions locks them all first, in a fixed order (moveBatch),
 *   before any GL posting, so concurrent documents cannot deadlock;
 * - moves are never back-dated before a position's last move, and never into a closed period;
 * - callers move stock before any GL posting of their own, with one moveBatch per transaction
 *   (positions, then the journal series row: one lock order everywhere).
 */

export class InventoryError extends Error {}

const qtyStr = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/, 'quantity must be a positive decimal');
const moneyStr = z
  .string()
  .regex(/^\d{1,14}(\.\d{1,6})?$/, 'amount must be a non-negative decimal');

async function settings(
  c: PoolClient,
  companyId: string,
): Promise<{ inventory_account_id: string; adjustment_account_id: string }> {
  const r = await c.query<{ inventory_account_id: string; adjustment_account_id: string }>(
    'select inventory_account_id, adjustment_account_id from inv.settings where company_id = $1',
    [companyId],
  );
  if (!r.rows[0]) throw new InventoryError('inventory is not set up for this company');
  return r.rows[0];
}

async function functional(
  c: PoolClient,
  companyId: string,
): Promise<{ code: string; minor: number }> {
  const r = await c.query<{ functional_currency: string; minor_units: number }>(
    `select s.functional_currency, cu.minor_units from ledger.company_settings s
       join ledger.currency cu on cu.code = s.functional_currency where s.company_id = $1`,
    [companyId],
  );
  const row = r.rows[0];
  if (!row) throw new InventoryError('company has no ledger settings');
  return { code: row.functional_currency, minor: row.minor_units };
}

export async function setupInventory(
  c: PoolClient,
  companyId: string,
  a: { inventory: string; adjustment: string; assembly?: string },
): Promise<void> {
  if (a.assembly && (a.assembly === a.inventory || a.assembly === a.adjustment))
    throw new InventoryError('the assembly clearing account must be its own account');
  await c.query(
    `insert into inv.settings (company_id, inventory_account_id, adjustment_account_id, assembly_account_id) values ($1,$2,$3,$4)
       on conflict (company_id) do update set assembly_account_id = coalesce(inv.settings.assembly_account_id, excluded.assembly_account_id)`,
    [companyId, a.inventory, a.adjustment, a.assembly ?? null],
  );
}

export const itemInput = z.object({
  companyId: z.uuid(),
  sku: z.string().min(1).max(60),
  nameHe: z.string().min(1).max(200),
  nameEn: z.string().min(1).max(200),
  kind: z.enum(['stock', 'service', 'kit']).default('stock'),
  uom: z.string().min(1).max(20).default('unit'),
  /** List prices: order lines start from them. */
  salePrice: z
    .string()
    .regex(/^\d{1,14}(\.\d{1,6})?$/)
    .optional(),
  purchasePrice: z
    .string()
    .regex(/^\d{1,14}(\.\d{1,6})?$/)
    .optional(),
});

export async function createItem(c: PoolClient, raw: z.input<typeof itemInput>): Promise<string> {
  const x = itemInput.parse(raw);
  const r = await c.query<{ id: string }>(
    'insert into inv.item (company_id, sku, name_he, name_en, kind, uom, sale_price, purchase_price) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [
      x.companyId,
      x.sku,
      x.nameHe,
      x.nameEn,
      x.kind,
      x.uom,
      x.salePrice ?? null,
      x.purchasePrice ?? null,
    ],
  );
  return r.rows[0]?.id as string;
}

export async function createWarehouse(
  c: PoolClient,
  raw: { companyId: string; code: string; nameHe: string; nameEn: string },
): Promise<string> {
  const r = await c.query<{ id: string }>(
    'insert into inv.warehouse (company_id, code, name_he, name_en) values ($1,$2,$3,$4) returning id',
    [raw.companyId, raw.code, raw.nameHe, raw.nameEn],
  );
  return r.rows[0]?.id as string;
}

/** Locks positions in a fixed order (item id, then warehouse id), creating empty ones as needed. */
export async function lockPositions(
  c: PoolClient,
  companyId: string,
  pairs: { itemId: string; warehouseId: string }[],
): Promise<void> {
  const unique = [...new Map(pairs.map((p) => [`${p.itemId}|${p.warehouseId}`, p])).values()].sort(
    (p, q) =>
      p.itemId === q.itemId
        ? p.warehouseId < q.warehouseId
          ? -1
          : 1
        : p.itemId < q.itemId
          ? -1
          : 1,
  );
  for (const p of unique) {
    const item = await c.query<{ kind: string }>('select kind from inv.item where id = $1', [
      p.itemId,
    ]);
    if (!item.rows[0]) throw new InventoryError('item not found');
    if (item.rows[0].kind === 'service') throw new InventoryError('services are not stocked');
    await c.query(
      'insert into inv.position (company_id, item_id, warehouse_id) values ($1,$2,$3) on conflict (item_id, warehouse_id) do nothing',
      [companyId, p.itemId, p.warehouseId],
    );
    await c.query(
      'select 1 from inv.position where item_id = $1 and warehouse_id = $2 for update',
      [p.itemId, p.warehouseId],
    );
  }
}

async function readPosition(
  c: PoolClient,
  itemId: string,
  warehouseId: string,
): Promise<{ qty: Decimal; value: Decimal; lastDate: string | null }> {
  const r = await c.query<{ qty: string; value: string; last_date: string | null }>(
    `select p.qty, p.value,
            (select to_char(max(m.move_date), 'YYYY-MM-DD') from inv.move m where m.item_id = p.item_id and m.warehouse_id = p.warehouse_id) as last_date
       from inv.position p where p.item_id = $1 and p.warehouse_id = $2`,
    [itemId, warehouseId],
  );
  const p = r.rows[0];
  if (!p) throw new InventoryError('position not found');
  return { qty: new Decimal(p.qty), value: new Decimal(p.value), lastDate: p.last_date };
}

type InType = 'receipt' | 'adjust_in';
type OutType = 'issue' | 'adjust_out';

export interface MoveRequest {
  companyId: string;
  itemId: string;
  warehouseId: string;
  qty: string;
  date: string;
  source: { module: string; docType: string; docId: string };
  /** Unique per move within a document; keep it short (the GL key adds about 90 characters). */
  operationKey: string;
  /** Account on the other side of the GL entry (GRNI, COGS, adjustment, WIP...). Required. */
  offsetAccountId: string;
}
export type MoveInRequest = MoveRequest & { direction: 'in'; value: string; type?: InType };
export type MoveOutRequest = MoveRequest & { direction: 'out'; type?: OutType };

export interface MoveResult {
  moveId: string;
  value: string;
  replayed: boolean;
}

const moveShape = z.object({
  companyId: z.uuid(),
  itemId: z.uuid(),
  warehouseId: z.uuid(),
  qty: qtyStr,
  date: z.iso.date(),
  source: z.object({
    module: z.string().min(1).max(60),
    docType: z.string().min(1).max(60),
    docId: z.string().min(1).max(200),
  }),
  operationKey: z.string().min(1).max(100),
  offsetAccountId: z.uuid().optional(),
  value: moneyStr.optional(),
});

async function checkDate(
  c: PoolClient,
  companyId: string,
  date: string,
  lastDate: string | null,
): Promise<void> {
  if (lastDate && date < lastDate)
    throw new InventoryError(`moves cannot be dated before the last move (${lastDate})`);
  const p = await c.query<{ status: string }>(
    'select status from ledger.period where company_id = $1 and $2::date between starts_on and ends_on',
    [companyId, date],
  );
  if (!p.rows[0]) throw new InventoryError(`no period for ${date}`);
  if (p.rows[0].status === 'closed') throw new InventoryError(`period for ${date} is closed`);
}

/** One move, with the position already locked by the caller. */
async function applyMove(
  c: PoolClient,
  r: {
    companyId: string;
    itemId: string;
    warehouseId: string;
    qty: string;
    date: string;
    source: MoveRequest['source'];
    operationKey: string;
    offsetAccountId?: string;
    value?: string;
  },
  direction: 'in' | 'out',
  type: string,
  by: string,
): Promise<MoveResult> {
  moveShape.parse(r);
  // Normalize numbers so "10.00" and "10" hash the same.
  const requestHash = createHash('sha256')
    .update(
      canonicalJson({
        ...r,
        qty: new Decimal(r.qty).toFixed(),
        ...(r.value !== undefined ? { value: new Decimal(r.value).toFixed() } : {}),
        direction,
        type,
      }),
    )
    .digest('hex');
  const prior = await c.query<{ id: string; value: string; request_hash: string }>(
    'select id, value, request_hash from inv.move where company_id = $1 and operation_key = $2 and item_id = $3 and warehouse_id = $4 and move_type = $5',
    [r.companyId, r.operationKey, r.itemId, r.warehouseId, type],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new InventoryError('operation key reused with a different stock move');
    return {
      moveId: prior.rows[0].id,
      value: new Decimal(prior.rows[0].value).abs().toFixed(),
      replayed: true,
    };
  }
  const qty = new Decimal(r.qty);
  if (qty.isZero()) throw new InventoryError('quantity must be positive');
  const fc = await functional(c, r.companyId);
  const pos = await readPosition(c, r.itemId, r.warehouseId);
  await checkDate(c, r.companyId, r.date, pos.lastDate);

  let value: Decimal;
  if (direction === 'in') {
    value = roundTo(new Decimal(r.value ?? '0'), fc.minor);
  } else {
    if (qty.greaterThan(pos.qty))
      throw new InventoryError(`not enough stock: ${pos.qty.toFixed()} available`);
    value = qty.equals(pos.qty)
      ? pos.value
      : roundTo(pos.value.times(qty).dividedBy(pos.qty), fc.minor);
  }
  const signedQty = direction === 'in' ? qty : qty.neg();
  const signedValue = direction === 'in' ? value : value.neg();
  const after = { qty: pos.qty.plus(signedQty), value: pos.value.plus(signedValue) };

  let entryId: string | null = null;
  if (r.offsetAccountId && !value.isZero()) {
    const s = await settings(c, r.companyId);
    const entry = await post(
      c,
      {
        companyId: r.companyId,
        operationKey: `inv:${r.operationKey}:${r.itemId}:${r.warehouseId}:${type}`,
        accountingDate: r.date,
        source: r.source,
        memo: `Stock ${type}`,
        lines: [
          {
            accountId: s.inventory_account_id,
            side: direction === 'in' ? 'debit' : 'credit',
            amount: value.toFixed(),
            currency: fc.code,
          },
          {
            accountId: r.offsetAccountId,
            side: direction === 'in' ? 'credit' : 'debit',
            amount: value.toFixed(),
            currency: fc.code,
          },
        ],
      },
      by,
    );
    entryId = entry.id;
  }
  await c.query(
    'update inv.position set qty = $3, value = $4 where item_id = $1 and warehouse_id = $2',
    [r.itemId, r.warehouseId, after.qty.toFixed(), after.value.toFixed()],
  );
  const m = await c.query<{ id: string }>(
    `insert into inv.move (company_id, item_id, warehouse_id, move_date, move_type, qty, value, qty_after, value_after,
       source_module, source_doc_type, source_doc_id, operation_key, request_hash, journal_entry_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
    [
      r.companyId,
      r.itemId,
      r.warehouseId,
      r.date,
      type,
      signedQty.toFixed(),
      signedValue.toFixed(),
      after.qty.toFixed(),
      after.value.toFixed(),
      r.source.module,
      r.source.docType,
      r.source.docId,
      r.operationKey,
      requestHash,
      entryId,
      by,
    ],
  );
  return { moveId: m.rows[0]?.id as string, value: value.toFixed(), replayed: false };
}

/**
 * Applies several moves of one document: locks every position first (sorted), then moves.
 * Every move posts to the GL against its offset account.
 */
export async function moveBatch(
  c: PoolClient,
  moves: (MoveInRequest | MoveOutRequest)[],
  by: string,
): Promise<MoveResult[]> {
  if (!moves.length) return [];
  // Assembly moves belong to assemble(), which writes the assembly document with them.
  const inTypes = ['receipt', 'adjust_in'];
  const outTypes = ['issue', 'adjust_out'];
  for (const m of moves) {
    if (!m.offsetAccountId) {
      throw new InventoryError(
        'every stock move needs an offset account (only transfers skip the GL)',
      );
    }
    if (m.type && !(m.direction === 'in' ? inTypes : outTypes).includes(m.type)) {
      throw new InventoryError(`move type ${m.type} is not allowed here`);
    }
  }
  const companyId = moves[0]?.companyId as string;
  if (moves.some((m) => m.companyId !== companyId))
    throw new InventoryError('one company per document');
  await lockPositions(c, companyId, moves);
  const out: MoveResult[] = [];
  for (const m of moves) {
    out.push(
      await applyMove(
        c,
        m,
        m.direction,
        m.type ?? (m.direction === 'in' ? 'receipt' : 'issue'),
        by,
      ),
    );
  }
  return out;
}

/** Stock in at a known functional value (receipts, adjustments in, assembly output). */
export async function moveIn(
  c: PoolClient,
  r: Omit<MoveInRequest, 'direction'>,
  by: string,
): Promise<MoveResult> {
  const [res] = await moveBatch(c, [{ ...r, direction: 'in' }], by);
  return res as MoveResult;
}

/** Stock out at moving average; the move that empties the position takes its remaining value. */
export async function moveOut(
  c: PoolClient,
  r: Omit<MoveOutRequest, 'direction'>,
  by: string,
): Promise<MoveResult> {
  const [res] = await moveBatch(c, [{ ...r, direction: 'out' }], by);
  return res as MoveResult;
}

/**
 * Adds value to stock on hand without changing quantity (landed cost, price corrections):
 * Dr inventory / Cr offset. The position must hold stock; the average cost rises.
 */
export async function addValue(
  c: PoolClient,
  r: {
    companyId: string;
    itemId: string;
    warehouseId: string;
    value: string;
    date: string;
    source: MoveRequest['source'];
    operationKey: string;
    offsetAccountId: string;
  },
  by: string,
): Promise<MoveResult> {
  z.object({ value: moneyStr, operationKey: z.string().min(1).max(100), date: z.iso.date() }).parse(
    r,
  );
  const requestHash = createHash('sha256')
    .update(canonicalJson({ ...r, value: new Decimal(r.value).toFixed(), type: 'cost_adjust' }))
    .digest('hex');
  await lockPositions(c, r.companyId, [{ itemId: r.itemId, warehouseId: r.warehouseId }]);
  const prior = await c.query<{ id: string; value: string; request_hash: string }>(
    "select id, value, request_hash from inv.move where company_id = $1 and operation_key = $2 and item_id = $3 and warehouse_id = $4 and move_type = 'cost_adjust'",
    [r.companyId, r.operationKey, r.itemId, r.warehouseId],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].request_hash !== requestHash)
      throw new InventoryError('operation key reused with a different value adjustment');
    return {
      moveId: prior.rows[0].id,
      value: new Decimal(prior.rows[0].value).toFixed(),
      replayed: true,
    };
  }
  const fc = await functional(c, r.companyId);
  const value = roundTo(new Decimal(r.value), fc.minor);
  const pos = await readPosition(c, r.itemId, r.warehouseId);
  await checkDate(c, r.companyId, r.date, pos.lastDate);
  if (pos.qty.isZero()) throw new InventoryError('there is no stock to add value to');
  const s = await settings(c, r.companyId);
  let entryId: string | null = null;
  if (!value.isZero()) {
    const entry = await post(
      c,
      {
        companyId: r.companyId,
        operationKey: `inv:${r.operationKey}:${r.itemId}:${r.warehouseId}:cost_adjust`,
        accountingDate: r.date,
        source: r.source,
        memo: 'Stock value adjustment',
        lines: [
          {
            accountId: s.inventory_account_id,
            side: 'debit',
            amount: value.toFixed(),
            currency: fc.code,
          },
          {
            accountId: r.offsetAccountId,
            side: 'credit',
            amount: value.toFixed(),
            currency: fc.code,
          },
        ],
      },
      by,
    );
    entryId = entry.id;
  }
  const after = { qty: pos.qty, value: pos.value.plus(value) };
  await c.query('update inv.position set value = $3 where item_id = $1 and warehouse_id = $2', [
    r.itemId,
    r.warehouseId,
    after.value.toFixed(),
  ]);
  const m = await c.query<{ id: string }>(
    `insert into inv.move (company_id, item_id, warehouse_id, move_date, move_type, qty, value, qty_after, value_after,
       source_module, source_doc_type, source_doc_id, operation_key, request_hash, journal_entry_id, created_by)
     values ($1,$2,$3,$4,'cost_adjust',0,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [
      r.companyId,
      r.itemId,
      r.warehouseId,
      r.date,
      value.toFixed(),
      after.qty.toFixed(),
      after.value.toFixed(),
      r.source.module,
      r.source.docType,
      r.source.docId,
      r.operationKey,
      requestHash,
      entryId,
      by,
    ],
  );
  return { moveId: m.rows[0]?.id as string, value: value.toFixed(), replayed: false };
}

/**
 * Facts about locked positions for other modules (landed cost): quantity on hand, the last move
 * date, and quantities that left since a date by transfer or assembly (stock still owned, elsewhere).
 */
export async function positionFacts(
  c: PoolClient,
  companyId: string,
  pairs: { itemId: string; warehouseId: string }[],
  since: string,
): Promise<Map<string, { qty: string; lastDate: string | null; movedAwaySince: string }>> {
  const out = new Map<string, { qty: string; lastDate: string | null; movedAwaySince: string }>();
  for (const p of pairs) {
    const r = await c.query<{ qty: string | null; last_date: string | null; away: string | null }>(
      `select (select qty from inv.position where company_id = $1 and item_id = $2 and warehouse_id = $3) as qty,
              (select to_char(max(move_date), 'YYYY-MM-DD') from inv.move where company_id = $1 and item_id = $2 and warehouse_id = $3) as last_date,
              (select -sum(qty) from inv.move where company_id = $1 and item_id = $2 and warehouse_id = $3
                  and move_type in ('transfer_out', 'assembly_out') and move_date >= $4) as away`,
      [companyId, p.itemId, p.warehouseId, since],
    );
    const row = r.rows[0];
    out.set(`${p.itemId}|${p.warehouseId}`, {
      qty: row?.qty ?? '0',
      lastDate: row?.last_date ?? null,
      movedAwaySince: row?.away ?? '0',
    });
  }
  return out;
}

/** Moves stock between warehouses at its average value (no GL effect: same inventory account). */
export async function transfer(
  c: PoolClient,
  r: {
    companyId: string;
    itemId: string;
    fromWarehouseId: string;
    toWarehouseId: string;
    qty: string;
    date: string;
    operationKey: string;
  },
  by: string,
): Promise<{ value: string }> {
  if (r.fromWarehouseId === r.toWarehouseId)
    throw new InventoryError('choose two different warehouses');
  await lockPositions(c, r.companyId, [
    { itemId: r.itemId, warehouseId: r.fromWarehouseId },
    { itemId: r.itemId, warehouseId: r.toWarehouseId },
  ]);
  const source = { module: 'inventory', docType: 'transfer', docId: r.operationKey };
  const base = {
    companyId: r.companyId,
    itemId: r.itemId,
    qty: r.qty,
    date: r.date,
    source,
    operationKey: r.operationKey,
  };
  const out = await applyMove(
    c,
    { ...base, warehouseId: r.fromWarehouseId },
    'out',
    'transfer_out',
    by,
  );
  await applyMove(
    c,
    { ...base, warehouseId: r.toWarehouseId, value: out.value },
    'in',
    'transfer_in',
    by,
  );
  return { value: out.value };
}

/** Stock count adjustment: in at a given unit cost, or out at average; posts to the adjustment account. */
export async function adjust(
  c: PoolClient,
  r: {
    companyId: string;
    itemId: string;
    warehouseId: string;
    qty: string;
    direction: 'in' | 'out';
    unitCost?: string;
    date: string;
    operationKey: string;
    reason: string;
  },
  by: string,
): Promise<MoveResult> {
  const qty = qtyStr.parse(r.qty);
  const s = await settings(c, r.companyId);
  const base = {
    companyId: r.companyId,
    itemId: r.itemId,
    warehouseId: r.warehouseId,
    qty,
    date: r.date,
    operationKey: r.operationKey,
    offsetAccountId: s.adjustment_account_id,
    source: {
      module: 'inventory',
      docType: 'adjustment',
      docId: r.reason.slice(0, 100) || 'adjustment',
    },
  };
  if (r.direction === 'in') {
    if (!r.unitCost) throw new InventoryError('an adjustment in needs a unit cost');
    const unitCost = moneyStr.parse(r.unitCost);
    return moveIn(
      c,
      { ...base, value: new Decimal(qty).times(unitCost).toFixed(), type: 'adjust_in' },
      by,
    );
  }
  return moveOut(c, { ...base, type: 'adjust_out' }, by);
}

/** Stock valuation in functional currency, by item and warehouse, with the GL inventory balance beside it. */
export async function valuation(c: PoolClient, companyId: string) {
  const fc = await functional(c, companyId);
  const s = await settings(c, companyId);
  const r = await c.query<{ sku: string; warehouse: string; qty: string; value: string }>(
    `select i.sku, w.code as warehouse, p.qty, p.value from inv.position p
       join inv.item i on i.id = p.item_id join inv.warehouse w on w.id = p.warehouse_id
      where p.company_id = $1 and p.qty > 0 order by i.sku, w.code`,
    [companyId],
  );
  const gl = await c.query<{ b: string | null }>(
    'select sum(debit_func - credit_func) as b from ledger.journal_line where company_id = $1 and account_id = $2',
    [companyId, s.inventory_account_id],
  );
  const total = r.rows.reduce((t, x) => t.plus(x.value), new Decimal(0));
  const glBalance = new Decimal(gl.rows[0]?.b ?? 0);
  return {
    rows: r.rows,
    total: total.toFixed(fc.minor),
    glBalance: glBalance.toFixed(fc.minor),
    difference: total.minus(glBalance).toFixed(fc.minor),
  };
}

async function nextDocNo(c: PoolClient, companyId: string, series: string): Promise<number> {
  const r = await c.query<{ no: string }>(
    `insert into inv.doc_series (company_id, series, next_no) values ($1, $2, 2)
       on conflict (company_id, series) do update set next_no = inv.doc_series.next_no + 1
     returning next_no - 1 as no`,
    [companyId, series],
  );
  return Number(r.rows[0]?.no);
}

export const bomInput = z.object({
  companyId: z.uuid(),
  kitItemId: z.uuid(),
  components: z
    .array(z.object({ itemId: z.uuid(), qtyPer: qtyStr }))
    .min(1)
    .max(200),
});

/** Sets (replaces) the bill of materials of a kit item. */
export async function setBom(c: PoolClient, raw: z.input<typeof bomInput>): Promise<void> {
  const x = bomInput.parse(raw);
  // One BOM change at a time per company: keeps replace-all atomic and the cycle check sound.
  await c.query("select pg_advisory_xact_lock(hashtext('inv.bom:' || $1))", [x.companyId]);
  const ids = x.components.map((k) => k.itemId);
  if (new Set(ids).size !== ids.length) throw new InventoryError('a component appears twice');
  if (ids.includes(x.kitItemId)) throw new InventoryError('a kit cannot contain itself');
  const items = await c.query<{ id: string; kind: string }>(
    'select id, kind from inv.item where company_id = $1 and id = any ($2::uuid[])',
    [x.companyId, [x.kitItemId, ...ids]],
  );
  const kind = (id: string) => items.rows.find((r) => r.id === id)?.kind;
  if (kind(x.kitItemId) !== 'kit') throw new InventoryError('the BOM item must be a kit');
  for (const k of x.components) {
    const kd = kind(k.itemId);
    if (!kd) throw new InventoryError('component not found');
    if (kd === 'service') throw new InventoryError('services cannot be kit components');
    if (new Decimal(k.qtyPer).isZero())
      throw new InventoryError('component quantity must be positive');
  }
  // A kit nested inside one of its components would loop forever.
  const cycle = await c.query(
    `with recursive tree(item) as (
       select component_item_id from inv.bom_line where kit_item_id = any ($2::uuid[]) and company_id = $1
       union select b.component_item_id from inv.bom_line b join tree on b.kit_item_id = tree.item where b.company_id = $1)
     select 1 from tree where item = $3 limit 1`,
    [x.companyId, ids, x.kitItemId],
  );
  if (cycle.rows[0]) throw new InventoryError('this BOM would make the kit contain itself');
  await c.query('delete from inv.bom_line where company_id = $1 and kit_item_id = $2', [
    x.companyId,
    x.kitItemId,
  ]);
  for (const k of x.components) {
    await c.query(
      'insert into inv.bom_line (company_id, kit_item_id, component_item_id, qty_per) values ($1,$2,$3,$4)',
      [x.companyId, x.kitItemId, k.itemId, k.qtyPer],
    );
  }
}

async function priorAssembly(
  c: PoolClient,
  companyId: string,
  operationKey: string,
  requestHash: string,
): Promise<{ id: string; docNo: number; value: string; replayed: true } | null> {
  const prior = await c.query<{
    id: string;
    doc_no: string;
    value_func: string;
    request_hash: string;
  }>(
    'select id, doc_no, value_func, request_hash from inv.assembly where company_id = $1 and operation_key = $2',
    [companyId, operationKey],
  );
  const p = prior.rows[0];
  if (!p) return null;
  if (p.request_hash !== requestHash)
    throw new InventoryError('operation key reused with a different assembly');
  return {
    id: p.id,
    docNo: Number(p.doc_no),
    value: new Decimal(p.value_func).toFixed(),
    replayed: true,
  };
}

export const assemblyInput = z.object({
  companyId: z.uuid(),
  kitItemId: z.uuid(),
  warehouseId: z.uuid(),
  qty: qtyStr,
  date: z.iso.date(),
  operationKey: z.string().min(1).max(50),
});

/**
 * Assembles kits from their BOM in one warehouse: issues every component at moving average
 * (Dr assembly clearing / Cr inventory) and receives the kits at the sum of those values
 * (Dr inventory / Cr assembly clearing). Clearing nets to zero; valuation keeps matching GL.
 */
export async function assemble(
  c: PoolClient,
  raw: z.input<typeof assemblyInput>,
  by: string,
): Promise<{ id: string; docNo: number; value: string; replayed: boolean }> {
  const x = assemblyInput.parse(raw);
  if (new Decimal(x.qty).isZero()) throw new InventoryError('quantity must be positive');
  const requestHash = createHash('sha256')
    .update(canonicalJson({ ...x, qty: new Decimal(x.qty).toFixed() }))
    .digest('hex');
  // A retry replays the stored result before any check that could have changed since.
  const first = await priorAssembly(c, x.companyId, x.operationKey, requestHash);
  if (first) return first;
  const s = await c.query<{ assembly_account_id: string | null }>(
    'select assembly_account_id from inv.settings where company_id = $1',
    [x.companyId],
  );
  const clearing = s.rows[0]?.assembly_account_id;
  if (!clearing) throw new InventoryError('assembly is not set up (no assembly clearing account)');
  const bom = await c.query<{ component_item_id: string; qty_per: string }>(
    'select component_item_id, qty_per from inv.bom_line where company_id = $1 and kit_item_id = $2 order by component_item_id',
    [x.companyId, x.kitItemId],
  );
  if (!bom.rows.length) throw new InventoryError('the kit has no bill of materials');
  const kit = await c.query<{ kind: string }>(
    'select kind from inv.item where company_id = $1 and id = $2',
    [x.companyId, x.kitItemId],
  );
  if (kit.rows[0]?.kind !== 'kit') throw new InventoryError('only kit items can be assembled');
  // Lock order: positions first (sorted), then the document series and the journal series.
  await lockPositions(c, x.companyId, [
    { itemId: x.kitItemId, warehouseId: x.warehouseId },
    ...bom.rows.map((b) => ({ itemId: b.component_item_id, warehouseId: x.warehouseId })),
  ]);
  // Checked again under the locks: a concurrent call with the same key may have just committed.
  const again = await priorAssembly(c, x.companyId, x.operationKey, requestHash);
  if (again) return again;
  const docNo = await nextDocNo(c, x.companyId, 'assembly');
  const source = { module: 'inventory', docType: 'assembly', docId: String(docNo) };
  const base = {
    companyId: x.companyId,
    warehouseId: x.warehouseId,
    date: x.date,
    source,
    offsetAccountId: clearing,
  };
  const consumed: { itemId: string; qty: string; value: string }[] = [];
  let total = new Decimal(0);
  for (const b of bom.rows) {
    const qty = new Decimal(b.qty_per).times(x.qty).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
    if (qty.isZero()) throw new InventoryError('a component quantity rounds to zero');
    const out = await applyMove(
      c,
      {
        ...base,
        itemId: b.component_item_id,
        qty: qty.toFixed(),
        operationKey: `asm:${x.operationKey}`,
      },
      'out',
      'assembly_out',
      by,
    );
    consumed.push({ itemId: b.component_item_id, qty: qty.toFixed(), value: out.value });
    total = total.plus(out.value);
  }
  await applyMove(
    c,
    {
      ...base,
      itemId: x.kitItemId,
      qty: x.qty,
      value: total.toFixed(),
      operationKey: `asm:${x.operationKey}`,
    },
    'in',
    'assembly_in',
    by,
  );
  const a = await c.query<{ id: string }>(
    `insert into inv.assembly (company_id, doc_no, kit_item_id, warehouse_id, qty, assembly_date, value_func, operation_key, request_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      x.companyId,
      docNo,
      x.kitItemId,
      x.warehouseId,
      x.qty,
      x.date,
      total.toFixed(),
      x.operationKey,
      requestHash,
      by,
    ],
  );
  const id = a.rows[0]?.id as string;
  for (const k of consumed) {
    await c.query(
      'insert into inv.assembly_line (assembly_id, company_id, component_item_id, qty, value_func) values ($1,$2,$3,$4,$5)',
      [id, x.companyId, k.itemId, k.qty, k.value],
    );
  }
  return { id, docNo, value: total.toFixed(), replayed: false };
}

export const openingStockInput = z.object({
  companyId: z.uuid(),
  itemId: z.uuid(),
  warehouseId: z.uuid(),
  qty: qtyStr,
  unitCost: moneyStr,
  date: z.iso.date(),
  operationKey: z.string().min(1).max(60),
});

/** Opening stock from the old system (T40): Dr inventory / Cr opening clearing, at its cost. */
export async function openingStock(
  c: PoolClient,
  raw: z.input<typeof openingStockInput>,
  by: string,
): Promise<MoveResult> {
  const x = openingStockInput.parse(raw);
  const clearing = await openingAccount(c, x.companyId);
  return moveIn(
    c,
    {
      companyId: x.companyId,
      itemId: x.itemId,
      warehouseId: x.warehouseId,
      qty: x.qty,
      value: new Decimal(x.qty).times(x.unitCost).toFixed(),
      date: x.date,
      source: { module: 'inventory', docType: 'opening', docId: x.operationKey },
      operationKey: `open:${x.operationKey}`,
      offsetAccountId: clearing,
      type: 'adjust_in',
    },
    by,
  );
}
