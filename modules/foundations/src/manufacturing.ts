import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { ModuleDef } from '@erp4/entities';
import { assemble } from '@erp4/inventory';
import { L, date, longtext, num, ref, status, text } from './defs.ts';

export class ManufacturingError extends Error {}

export const manufacturing: ModuleDef = {
  key: 'mfg',
  label: L('ייצור', 'Manufacturing'),
  summary: L(
    'פקודות עבודה ומרכזי עבודה; ייצור לפי עץ מוצר בעלות מצטברת',
    'Work orders and work centers; production from the BOM at rolled-up cost',
  ),
  entities: [
    {
      name: 'mfg.work_order',
      module: 'mfg',
      label: L('פקודת עבודה', 'Work order'),
      plural: L('פקודות עבודה', 'Work orders'),
      display: 'qty',
      fields: [
        ref(
          'item_id',
          'פריט לייצור (ערכה עם עץ מוצר)',
          'Item to make (kit with a BOM)',
          'inv.item',
          { required: true },
        ),
        ref('warehouse_id', 'מחסן', 'Warehouse', 'inv.warehouse', { required: true }),
        num('qty', 'כמות', 'Quantity', { required: true }),
        date('due_date', 'תאריך יעד', 'Due date'),
        ref('work_center_id', 'מרכז עבודה', 'Work center', 'mfg.work_center'),
        status('status', 'סטטוס', 'Status', [
          ['planned', 'מתוכננת', 'Planned'],
          ['released', 'שוחררה לרצפה', 'Released'],
          ['done', 'הושלמה', 'Done'],
          ['cancelled', 'בוטלה', 'Cancelled'],
        ]),
        longtext('notes', 'הערות', 'Notes', { list: false }),
      ],
    },
    {
      name: 'mfg.work_center',
      module: 'mfg',
      label: L('מרכז עבודה', 'Work center'),
      plural: L('מרכזי עבודה', 'Work centers'),
      display: 'name',
      fields: [
        text('name', 'שם', 'Name', { required: true }),
        text('code', 'קוד', 'Code'),
        num('capacity_hours', 'קיבולת (שעות ביום)', 'Capacity (hours a day)'),
      ],
    },
  ],
  actions: [
    {
      command: 'mfg.completeWorkOrder',
      label: L(
        'השלם פקודת עבודה (צורך רכיבים ומכניס למלאי)',
        'Complete a work order (consumes components, receives stock)',
      ),
      fields: [
        ref('workOrderId', 'פקודת עבודה', 'Work order', 'mfg.work_order', { required: true }),
        date('date', 'תאריך', 'Date', { required: true }),
      ],
    },
  ],
};

export const completeInput = z.object({
  companyId: z.uuid(),
  workOrderId: z.uuid(),
  date: z.iso.date(),
  operationKey: z.string().min(1).max(200),
});

/**
 * Completes a work order: assembles its quantity from the item's BOM (inventory assembly). The
 * assembly is keyed by the work order, so a work order completes once, whoever retries it.
 */
export async function completeWorkOrder(
  c: PoolClient,
  raw: z.input<typeof completeInput>,
  by: string,
): Promise<{ id: string; assemblyId: string; value: string; replayed: boolean }> {
  const x = completeInput.parse(raw);
  const wo = await c.query<{
    item_id: string;
    warehouse_id: string;
    qty: string;
    status: string;
    assembly_id: string | null;
  }>(
    'select item_id, warehouse_id, qty, status, assembly_id from mfg.work_order where id = $1 and company_id = $2 for update',
    [x.workOrderId, x.companyId],
  );
  const w = wo.rows[0];
  if (!w) throw new ManufacturingError('work order not found');
  if (w.status === 'cancelled') throw new ManufacturingError('the work order is cancelled');
  const a = await assemble(
    c,
    {
      companyId: x.companyId,
      kitItemId: w.item_id,
      warehouseId: w.warehouse_id,
      qty: w.qty,
      date: x.date,
      operationKey: `wo:${x.workOrderId}`,
    },
    by,
  );
  if (w.status === 'done' && w.assembly_id !== a.id)
    throw new ManufacturingError('the work order was already completed');
  if (w.status !== 'done')
    await c.query(
      "update mfg.work_order set status = 'done', assembly_id = $3 where id = $1 and company_id = $2",
      [x.workOrderId, x.companyId, a.id],
    );
  return { id: x.workOrderId, assemblyId: a.id, value: a.value, replayed: a.replayed };
}
