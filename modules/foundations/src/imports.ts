import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { ModuleDef } from '@erp4/entities';
import { applyLandedCost } from '@erp4/purchasing';
import { L, date, longtext, money, ref, status, text } from './defs.ts';

export class ImportsError extends Error {}

export const imports: ModuleDef = {
  key: 'imp',
  label: L('תיקי יבוא', 'Import files'),
  summary: L(
    'משלוחים מחו"ל: מכולה, שטר מטען, עלויות נלוות והעמסה למלאי',
    'Shipments from abroad: container, bill of lading, landed costs into stock',
  ),
  entities: [
    {
      name: 'imp.import_file',
      module: 'imp',
      label: L('תיק יבוא', 'Import file'),
      plural: L('תיקי יבוא', 'Import files'),
      display: 'file_no',
      fields: [
        text('file_no', 'מספר תיק', 'File no.', { required: true }),
        ref('vendor_id', 'ספק', 'Vendor', 'ap.vendor'),
        ref('po_id', 'הזמנת רכש', 'Purchase order', 'purch.po'),
        text('container_no', 'מספר מכולה', 'Container no.'),
        text('bill_of_lading', 'שטר מטען', 'Bill of lading', { list: false }),
        status('incoterm', 'תנאי מכר', 'Incoterm', [
          ['FOB', 'FOB', 'FOB'],
          ['EXW', 'EXW', 'EXW'],
          ['CFR', 'CFR', 'CFR'],
          ['CIF', 'CIF', 'CIF'],
          ['DAP', 'DAP', 'DAP'],
          ['DDP', 'DDP', 'DDP'],
        ]),
        text('origin_country', 'ארץ מקור', 'Origin country'),
        date('eta', 'הגעה משוערת', 'ETA'),
        status('status', 'סטטוס', 'Status', [
          ['open', 'פתוח', 'Open'],
          ['shipped', 'נשלח', 'Shipped'],
          ['at_port', 'בנמל', 'At port'],
          ['customs', 'במכס', 'In customs'],
          ['cleared', 'שוחרר', 'Cleared'],
          ['received', 'התקבל', 'Received'],
          ['closed', 'סגור', 'Closed'],
        ]),
        longtext('notes', 'הערות', 'Notes', { list: false }),
      ],
    },
    {
      name: 'imp.cost',
      module: 'imp',
      label: L('עלות נלווית', 'Import cost'),
      plural: L('עלויות נלוות', 'Import costs'),
      display: 'amount',
      fields: [
        ref('import_file_id', 'תיק יבוא', 'Import file', 'imp.import_file', { required: true }),
        status('kind', 'סוג', 'Kind', [
          ['freight', 'הובלה', 'Freight'],
          ['customs', 'מכס', 'Customs'],
          ['insurance', 'ביטוח', 'Insurance'],
          ['port', 'נמל', 'Port'],
          ['broker', 'עמיל מכס', 'Customs broker'],
          ['other', 'אחר', 'Other'],
        ]),
        money('amount', 'סכום (מטבע הדיווח)', 'Amount (functional currency)', { required: true }),
        ref('vendor_id', 'ספק השירות', 'Service vendor', 'ap.vendor'),
        text('note', 'הערה', 'Note'),
      ],
    },
  ],
  actions: [
    {
      command: 'imp.applyCosts',
      label: L('העמס עלויות התיק למלאי', 'Apply the file costs to stock'),
      fields: [
        ref('importFileId', 'תיק יבוא', 'Import file', 'imp.import_file', { required: true }),
        date('costDate', 'תאריך', 'Date', { required: true }),
        ref('clearingAccountId', 'חשבון מעבר', 'Clearing account', 'ledger.account', {
          required: true,
        }),
      ],
    },
  ],
};

export const applyCostsInput = z.object({
  companyId: z.uuid(),
  importFileId: z.uuid(),
  costDate: z.iso.date(),
  clearingAccountId: z.uuid(),
  operationKey: z.string().min(1).max(200),
});

/** Sums the file's costs and applies them as landed cost to the receipts of its purchase order. */
export async function applyImportCosts(
  c: PoolClient,
  raw: z.input<typeof applyCostsInput>,
  by: string,
): Promise<{
  id: string;
  landedCostId: string;
  toInventory: string;
  toCogs: string;
  replayed: boolean;
}> {
  const x = applyCostsInput.parse(raw);
  const f = await c.query<{ po_id: string | null; landed_cost_id: string | null }>(
    'select po_id, landed_cost_id from imp.import_file where id = $1 and company_id = $2 for update',
    [x.importFileId, x.companyId],
  );
  const file = f.rows[0];
  if (!file) throw new ImportsError('import file not found');
  if (!file.po_id) throw new ImportsError('link the import file to a purchase order first');
  const costs = await c.query<{ amount: string }>(
    'select amount from imp.cost where import_file_id = $1',
    [x.importFileId],
  );
  const amount = costs.rows.reduce((t, r) => t.plus(r.amount), new Decimal(0));
  if (amount.isZero()) throw new ImportsError('the import file has no costs');
  const receipts = await c.query<{ id: string }>(
    'select id from purch.receipt where po_id = $1 and company_id = $2',
    [file.po_id, x.companyId],
  );
  if (!receipts.rows.length) throw new ImportsError('the purchase order has no goods receipts yet');
  const lc = await applyLandedCost(
    c,
    {
      companyId: x.companyId,
      receiptIds: receipts.rows.map((r) => r.id),
      amount: amount.toFixed(),
      costDate: x.costDate,
      clearingAccountId: x.clearingAccountId,
      operationKey: `imp:${x.importFileId}`,
    },
    by,
  );
  if (file.landed_cost_id && file.landed_cost_id !== lc.id)
    throw new ImportsError('landed cost was already applied for this import file');
  if (!file.landed_cost_id)
    await c.query('update imp.import_file set landed_cost_id = $2 where id = $1', [
      x.importFileId,
      lc.id,
    ]);
  return {
    id: x.importFileId,
    landedCostId: lc.id,
    toInventory: lc.toInventory,
    toCogs: lc.toCogs,
    replayed: lc.replayed,
  };
}
