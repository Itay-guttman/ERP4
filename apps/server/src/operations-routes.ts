import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  adjust,
  assemble,
  assemblyInput,
  bomInput,
  createItem,
  createWarehouse,
  itemInput,
  setBom,
  transfer,
  valuation,
} from '@erp4/inventory';
import {
  applyLandedCost,
  createPO,
  landedCostInput,
  matchBill,
  matchInput,
  poInput,
  receiptInput,
  receiveGoods,
} from '@erp4/purchasing';
import {
  createSO,
  cancelSO,
  cancelSOInput,
  deliver,
  deliveryInput,
  invoiceDeliveries,
  invoiceFromDeliveryInput,
  soInput,
} from '@erp4/sales';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

const qty = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const warehouseInput = z.object({
  companyId: z.uuid(),
  code: z.string().min(1).max(30),
  nameHe: z.string().min(1).max(200),
  nameEn: z.string().min(1).max(200),
});
const adjustInput = z.object({
  companyId: z.uuid(),
  itemId: z.uuid(),
  warehouseId: z.uuid(),
  qty,
  direction: z.enum(['in', 'out']),
  unitCost: qty.optional(),
  date: z.iso.date(),
  operationKey: z.string().min(1).max(60),
  reason: z.string().min(1).max(200),
});
const transferInput = z.object({
  companyId: z.uuid(),
  itemId: z.uuid(),
  fromWarehouseId: z.uuid(),
  toWarehouseId: z.uuid(),
  qty,
  date: z.iso.date(),
  operationKey: z.string().min(1).max(60),
});

/**
 * Inventory, purchasing and sales-order commands and reads (spec 6). Writes go through the
 * command bus (validated, authorized for the company, idempotent, audited).
 */
/** One-line descriptions for agents (catalog, OpenAPI, MCP). */
const SUMMARY: Record<string, string> = {
  'inv.createItem': 'Create an item (stock, service or kit).',
  'inv.createWarehouse': 'Create a warehouse.',
  'inv.adjust': 'Stock count adjustment in (at a unit cost) or out (at average cost).',
  'inv.transfer': 'Move stock between warehouses at average cost.',
  'inv.setBom': 'Set (replace) the bill of materials of a kit.',
  'inv.assemble': 'Assemble kits from their BOM at rolled-up cost.',
  'purch.createPO': 'Create a purchase order.',
  'purch.receiveGoods': 'Receive goods against a purchase order (Dr inventory / Cr GRNI).',
  'purch.matchBill': 'Record a vendor bill matched to PO lines (three-way match).',
  'purch.applyLandedCost': 'Allocate freight, customs and insurance to receipts.',
  'sales.createSO': 'Create a sales order.',
  'sales.cancelSO': 'Cancel a sales order nothing was delivered from.',
  'sales.deliver': 'Deliver goods for a sales order at average cost.',
  'sales.invoiceDeliveries': 'Invoice delivered, not yet invoiced quantities.',
  'inv.items': 'Items.',
  'inv.warehouses': 'Warehouses.',
  'inv.valuation': 'Stock valuation with the GL inventory balance and the difference.',
  'inv.positions': 'Stock on hand by item and warehouse.',
  'inv.boms': 'Bills of materials.',
  'inv.assemblies': 'Assembly documents.',
  'purch.orders': 'Purchase order lines with received and billed quantities.',
  'purch.receipts': 'Goods receipts.',
  'sales.orders': 'Sales order lines with delivered and invoiced quantities.',
};

/**
 * Inventory, purchasing and sales-order commands and reads (spec 6). Writes go through the
 * command bus (validated, authorized for the company, idempotent, audited).
 */
export function registerOperations(deps: Deps): void {
  const cmd = <S extends z.ZodType<{ companyId: string }>, R extends object>(
    name: string,
    input: S,
    operationKey: boolean,
    entity: string,
    fn: (c: PoolClient, x: z.infer<S>, user: string) => Promise<R>,
    recordId: (r: R) => string,
  ) =>
    defineCommand(deps, {
      name,
      module: name.split('.')[0] as string,
      summary: SUMMARY[name] ?? name,
      input,
      operationKey,
      entity,
      handle: fn,
      recordId,
    });

  cmd(
    'inv.createItem',
    itemInput,
    false,
    'inv.item',
    async (c, x) => ({ id: await createItem(c, x) }),
    (r) => r.id,
  );
  cmd(
    'inv.createWarehouse',
    warehouseInput,
    false,
    'inv.warehouse',
    async (c, x) => ({ id: await createWarehouse(c, x) }),
    (r) => r.id,
  );
  cmd(
    'inv.adjust',
    adjustInput,
    true,
    'inv.move',
    (c, { unitCost, ...x }, u) => adjust(c, unitCost ? { ...x, unitCost } : x, u),
    (r) => r.moveId,
  );
  cmd(
    'inv.transfer',
    transferInput,
    true,
    'inv.move',
    async (c, x, u) => ({ ...(await transfer(c, x, u)), id: x.operationKey }),
    (r) => r.id,
  );
  cmd(
    'inv.setBom',
    bomInput,
    false,
    'inv.bom',
    async (c, x) => {
      await setBom(c, x);
      return { id: x.kitItemId };
    },
    (r) => r.id,
  );
  cmd('inv.assemble', assemblyInput, true, 'inv.assembly', assemble, (r) => r.id);
  cmd('purch.createPO', poInput, true, 'purch.po', createPO, (r) => r.id);
  cmd('purch.receiveGoods', receiptInput, true, 'purch.receipt', receiveGoods, (r) => r.id);
  cmd('purch.matchBill', matchInput, true, 'ap.bill', matchBill, (r) => r.billId);
  cmd(
    'purch.applyLandedCost',
    landedCostInput,
    true,
    'purch.landed_cost',
    applyLandedCost,
    (r) => r.id,
  );
  cmd('sales.createSO', soInput, true, 'sales.so', createSO, (r) => r.id);
  cmd('sales.cancelSO', cancelSOInput, false, 'sales.so', cancelSO, (r) => r.id);
  cmd('sales.deliver', deliveryInput, true, 'sales.delivery', deliver, (r) => r.id);
  cmd(
    'sales.invoiceDeliveries',
    invoiceFromDeliveryInput,
    true,
    'ar.invoice',
    invoiceDeliveries,
    (r) => r.invoiceId,
  );

  const read = (path: string, run: (c: PoolClient, companyId: string) => Promise<unknown>) => {
    const name = path.replace('/v1/', '').replace('/', '.');
    defineQuery(deps, {
      name,
      module: name.split('.')[0] as string,
      summary: SUMMARY[name] ?? name,
      path,
      run: (c, p) => run(c, p.companyId),
    });
  };
  const rows = (sql: string) => async (c: PoolClient, companyId: string) =>
    (await c.query(sql, [companyId])).rows;

  read(
    '/v1/inv/items',
    rows(
      'select id, sku, name_he, name_en, kind, uom from inv.item where company_id = $1 order by sku',
    ),
  );
  read(
    '/v1/inv/warehouses',
    rows(
      'select id, code, name_he, name_en from inv.warehouse where company_id = $1 order by code',
    ),
  );
  read('/v1/inv/valuation', (c, companyId) => valuation(c, companyId));
  read(
    '/v1/inv/positions',
    rows(
      `select p.item_id, p.warehouse_id, p.qty, p.value from inv.position p
        where p.company_id = $1 and p.qty > 0`,
    ),
  );
  read(
    '/v1/inv/boms',
    rows(
      'select kit_item_id, component_item_id, qty_per from inv.bom_line where company_id = $1 order by kit_item_id, component_item_id',
    ),
  );
  read(
    '/v1/inv/assemblies',
    rows(
      "select id, doc_no, kit_item_id, warehouse_id, qty, to_char(assembly_date, 'YYYY-MM-DD') as assembly_date, value_func from inv.assembly where company_id = $1 order by doc_no desc limit 200",
    ),
  );
  read(
    '/v1/purch/orders',
    rows(
      `select l.id as line_id, l.po_id, p.doc_no, p.vendor_id, to_char(p.po_date, 'YYYY-MM-DD') as po_date, p.currency,
              l.line_no, l.item_id, l.warehouse_id, l.qty, l.unit_price,
              coalesce((select sum(qty) from purch.receipt_line r where r.po_line_id = l.id), 0) as received,
              coalesce((select sum(qty) from purch.match m where m.po_line_id = l.id), 0) as billed
         from purch.po_line l join purch.po p on p.id = l.po_id
        where p.company_id = $1 order by p.doc_no desc, l.line_no limit 1000`,
    ),
  );
  read(
    '/v1/purch/receipts',
    rows(
      `select r.id, r.doc_no, r.po_id, to_char(r.receipt_date, 'YYYY-MM-DD') as receipt_date,
              (select sum(value_func) from purch.receipt_line rl where rl.receipt_id = r.id) as value
         from purch.receipt r where r.company_id = $1 order by r.doc_no desc limit 500`,
    ),
  );
  read(
    '/v1/sales/orders',
    rows(
      `select l.id as line_id, l.so_id, s.doc_no, s.customer_id, to_char(s.so_date, 'YYYY-MM-DD') as so_date, s.currency,
              l.line_no, l.item_id, l.warehouse_id, l.qty, l.unit_price,
              coalesce((select sum(qty) from sales.delivery_line d where d.so_line_id = l.id), 0) as delivered,
              coalesce((select sum(qty) from sales.invoice_link i where i.so_line_id = l.id), 0) as invoiced
         from sales.so_line l join sales.so s on s.id = l.so_id
        where s.company_id = $1 order by s.doc_no desc, l.line_no limit 1000`,
    ),
  );
}
