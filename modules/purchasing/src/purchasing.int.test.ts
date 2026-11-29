import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import {
  createItem,
  createWarehouse,
  moveOut,
  setupInventory,
  transfer,
  valuation,
} from '@erp4/inventory';
import { createVendor, setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import {
  applyLandedCost,
  createPO,
  matchBill,
  receiveGoods,
  setupPurchasing,
} from './purchasing.ts';
import { setupSales } from '@erp4/sales';

let db: TestDb;
let seed: SeedResult;
let il: string;
let user: string;
let vendor: string;
let item: string;
let wh: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const bal = async (code: string) =>
  (await run((c) => trialBalance(c, il, '2026-12-31'))).rows.find((r) => r.code === code)
    ?.balance ?? '0.00';

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  await run(async (c) => {
    const m = await setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 });
    const x = (k: string) => m.get(k) as string;
    await setupAr(c, il, {
      ar: x('1300'),
      arForeign: x('1310'),
      sales: x('4100'),
      outputVat: x('2200'),
    });
    await setupAp(c, il, {
      ap: x('2100'),
      apForeign: x('2110'),
      inputVat: x('1500'),
      nondeductibleVat: x('6150'),
      withholding: x('2300'),
    });
    await setupInventory(c, il, { inventory: x('1400'), adjustment: x('5150') });
    await setupPurchasing(c, il, { grni: x('2150'), priceVariance: x('5150') });
    await setupSales(c, il, { cogs: x('5100') });
    return m;
  });
  vendor = await run((c) =>
    createVendor(c, {
      companyId: il,
      code: 'V-US',
      nameHe: 'ספק חו"ל',
      nameEn: 'US vendor',
      currency: 'USD',
      withholdingStatus: 'exempt',
    }),
  );
  item = await run((c) =>
    createItem(c, { companyId: il, sku: 'IMP-1', nameHe: 'מוצר יבוא', nameEn: 'Imported item' }),
  );
  wh = await run((c) =>
    createWarehouse(c, { companyId: il, code: 'MAIN', nameHe: 'ראשי', nameEn: 'Main' }),
  );
});
afterAll(async () => {
  await db.drop();
});

describe('procure-to-pay (G4)', () => {
  it('USD PO received in two parts and billed once: stock, GRNI and price/FX variance tie out', async () => {
    const po = await run((c) =>
      createPO(
        c,
        {
          companyId: il,
          vendorId: vendor,
          poDate: '2026-07-01',
          currency: 'USD',
          operationKey: 'po-1',
          lines: [{ itemId: item, warehouseId: wh, qty: '10', unitPrice: '100' }],
        },
        user,
      ),
    );
    const line = (
      await run((c) =>
        c.query<{ id: string }>('select id from purch.po_line where po_id = $1', [po.id]),
      )
    ).rows[0]?.id as string;
    await expect(
      run((c) =>
        receiveGoods(
          c,
          {
            companyId: il,
            poId: po.id,
            receiptDate: '2026-07-05',
            rate: '3.60',
            operationKey: 'rc-over',
            lines: [{ poLineId: line, qty: '11' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than ordered/);
    const r1 = await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-07-05',
          rate: '3.60',
          operationKey: 'rc-1',
          lines: [{ poLineId: line, qty: '6' }],
        },
        user,
      ),
    );
    expect(r1.value).toBe('2160');
    await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-07-10',
          rate: '3.70',
          operationKey: 'rc-2',
          lines: [{ poLineId: line, qty: '4' }],
        },
        user,
      ),
    );
    expect(await bal('1400')).toBe('3640.00');
    expect(await bal('2150')).toBe('-3640.00');
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'INV-X',
            billDate: '2026-07-15',
            rate: '3.65',
            taxCode: 'EXEMPT',
            operationKey: 'b-price',
            matches: [{ poLineId: line, qty: '10', unitPrice: '110' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/differs from the PO/);
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'INV-Y',
            billDate: '2026-07-15',
            rate: '3.65',
            taxCode: 'EXEMPT',
            operationKey: 'b-qty',
            matches: [{ poLineId: line, qty: '11', unitPrice: '100' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than was received/);
    // $102 x 10 at 3.65 = ₪3,723 billed vs ₪3,640 received: ₪83 variance; GRNI back to zero.
    const m = await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'INV-1',
          billDate: '2026-07-15',
          rate: '3.65',
          taxCode: 'EXEMPT',
          operationKey: 'b-1',
          matches: [{ poLineId: line, qty: '10', unitPrice: '102' }],
        },
        user,
      ),
    );
    expect(m.variance).toBe('83');
    expect(await bal('2150')).toBe('0.00');
    expect(await bal('5150')).toBe('83.00');
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
    const again = await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'INV-1',
          billDate: '2026-07-15',
          rate: '3.65',
          taxCode: 'EXEMPT',
          operationKey: 'b-1',
          matches: [{ poLineId: line, qty: '10', unitPrice: '102' }],
        },
        user,
      ),
    );
    expect(again.replayed).toBe(true);
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'INV-1',
            billDate: '2026-07-15',
            rate: '3.65',
            taxCode: 'EXEMPT',
            operationKey: 'b-1',
            matches: [{ poLineId: line, qty: '9', unitPrice: '102' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/different bill/);
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'INV-2',
            billDate: '2026-07-16',
            rate: '3.65',
            taxCode: 'EXEMPT',
            operationKey: 'b-2',
            matches: [{ poLineId: line, qty: '1', unitPrice: '100' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than was received/);
  });

  it('a partial bill after receipts at different rates clears only the open receipt value', async () => {
    const po = await run((c) =>
      createPO(
        c,
        {
          companyId: il,
          vendorId: vendor,
          poDate: '2026-08-01',
          currency: 'USD',
          operationKey: 'po-2',
          lines: [{ itemId: item, warehouseId: wh, qty: '20', unitPrice: '10' }],
        },
        user,
      ),
    );
    const line = (
      await run((c) =>
        c.query<{ id: string }>('select id from purch.po_line where po_id = $1', [po.id]),
      )
    ).rows[0]?.id as string;
    const grniLine = async () =>
      (
        await run((c) =>
          c.query<{ s: string }>(
            'select coalesce(sum(rl.value_func), 0) - coalesce((select sum(grni_value_func) from purch.match where po_line_id = $1), 0) as s from purch.receipt_line rl where rl.po_line_id = $1',
            [line],
          ),
        )
      ).rows[0]?.s;
    await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-08-02',
          rate: '20',
          operationKey: 'rc2-1',
          lines: [{ poLineId: line, qty: '10' }],
        },
        user,
      ),
    ); // ₪2,000
    await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'P2-A',
          billDate: '2026-08-03',
          rate: '20',
          taxCode: 'EXEMPT',
          operationKey: 'b2-a',
          matches: [{ poLineId: line, qty: '10', unitPrice: '10' }],
        },
        user,
      ),
    );
    await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-08-04',
          rate: '10',
          operationKey: 'rc2-2',
          lines: [{ poLineId: line, qty: '10' }],
        },
        user,
      ),
    ); // ₪1,000
    const partial = await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'P2-B',
          billDate: '2026-08-05',
          rate: '10',
          taxCode: 'EXEMPT',
          operationKey: 'b2-b',
          matches: [{ poLineId: line, qty: '9', unitPrice: '10' }],
        },
        user,
      ),
    );
    expect(partial.variance).toBe('0'); // 9 units at ₪100 each, exactly the open receipt value
    expect(Number(await grniLine())).toBe(100);
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'P2-C',
            billDate: '2026-08-01',
            rate: '10',
            taxCode: 'EXEMPT',
            operationKey: 'b2-early',
            matches: [{ poLineId: line, qty: '1', unitPrice: '10' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/before the receipt/);
    await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'P2-C',
          billDate: '2026-08-06',
          rate: '10',
          taxCode: 'EXEMPT',
          operationKey: 'b2-c',
          matches: [{ poLineId: line, qty: '1', unitPrice: '10' }],
        },
        user,
      ),
    );
    expect(Number(await grniLine())).toBe(0);
  });

  it('landed cost raises the cost of stock on hand and expenses the part already sold', async () => {
    const accounts = await run((c) =>
      c.query<{ id: string; code: string }>(
        'select id, code from ledger.account where company_id = $1',
        [il],
      ),
    );
    const acct = (code: string) => accounts.rows.find((r) => r.code === code)?.id as string;
    const localVendor = await run((c) =>
      createVendor(c, {
        companyId: il,
        code: 'V-IL',
        nameHe: 'ספק מקומי',
        nameEn: 'Local vendor',
        currency: 'ILS',
        withholdingStatus: 'exempt',
      }),
    );
    const item3 = await run((c) =>
      createItem(c, { companyId: il, sku: 'LC-1', nameHe: 'מוצר', nameEn: 'Landed item' }),
    );
    const po = await run((c) =>
      createPO(
        c,
        {
          companyId: il,
          vendorId: localVendor,
          poDate: '2026-09-01',
          currency: 'ILS',
          operationKey: 'po-lc',
          lines: [{ itemId: item3, warehouseId: wh, qty: '10', unitPrice: '100' }],
        },
        user,
      ),
    );
    const line = (
      await run((c) =>
        c.query<{ id: string }>('select id from purch.po_line where po_id = $1', [po.id]),
      )
    ).rows[0]?.id as string;
    const rc = await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-09-02',
          operationKey: 'rc-lc',
          lines: [{ poLineId: line, qty: '10' }],
        },
        user,
      ),
    );
    await run((c) =>
      moveOut(
        c,
        {
          companyId: il,
          itemId: item3,
          warehouseId: wh,
          qty: '4',
          date: '2026-09-03',
          source: { module: 'test', docType: 'sale', docId: 's' },
          operationKey: 'sold-4',
          offsetAccountId: acct('5100'),
        },
        user,
      ),
    );
    const lc = await run((c) =>
      applyLandedCost(
        c,
        {
          companyId: il,
          receiptIds: [rc.id],
          amount: '200',
          costDate: '2026-09-04',
          clearingAccountId: acct('5200'),
          operationKey: 'lc-1',
        },
        user,
      ),
    );
    expect(lc).toMatchObject({ toInventory: '120', toCogs: '80' });
    const pos = await run((c) =>
      c.query<{ value: string }>(
        'select value from inv.position where item_id = $1 and warehouse_id = $2',
        [item3, wh],
      ),
    );
    expect(Number(pos.rows[0]?.value)).toBe(720);
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
    const again = await run((c) =>
      applyLandedCost(
        c,
        {
          companyId: il,
          receiptIds: [rc.id],
          amount: '200',
          costDate: '2026-09-04',
          clearingAccountId: acct('5200'),
          operationKey: 'lc-1',
        },
        user,
      ),
    );
    expect(again.replayed).toBe(true);
  });

  it('landed cost over two receipts of one position counts on-hand once; refuses bad receipts and moved stock', async () => {
    const accounts = await run((c) =>
      c.query<{ id: string; code: string }>(
        'select id, code from ledger.account where company_id = $1',
        [il],
      ),
    );
    const acct = (code: string) => accounts.rows.find((r) => r.code === code)?.id as string;
    const v = (
      await run((c) =>
        c.query<{ id: string }>(
          "select id from ap.vendor where company_id = $1 and code = 'V-IL'",
          [il],
        ),
      )
    ).rows[0]?.id as string;
    const it4 = await run((c) =>
      createItem(c, { companyId: il, sku: 'LC-2', nameHe: 'מוצר 2', nameEn: 'Landed 2' }),
    );
    const po = await run((c) =>
      createPO(
        c,
        {
          companyId: il,
          vendorId: v,
          poDate: '2026-09-10',
          currency: 'ILS',
          operationKey: 'po-lc2',
          lines: [{ itemId: it4, warehouseId: wh, qty: '20', unitPrice: '10' }],
        },
        user,
      ),
    );
    const line = (
      await run((c) =>
        c.query<{ id: string }>('select id from purch.po_line where po_id = $1', [po.id]),
      )
    ).rows[0]?.id as string;
    const r1 = await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-09-10',
          operationKey: 'rc-lc2a',
          lines: [{ poLineId: line, qty: '10' }],
        },
        user,
      ),
    );
    const r2 = await run((c) =>
      receiveGoods(
        c,
        {
          companyId: il,
          poId: po.id,
          receiptDate: '2026-09-10',
          operationKey: 'rc-lc2b',
          lines: [{ poLineId: line, qty: '10' }],
        },
        user,
      ),
    );
    await run((c) =>
      moveOut(
        c,
        {
          companyId: il,
          itemId: it4,
          warehouseId: wh,
          qty: '15',
          date: '2026-09-11',
          source: { module: 'test', docType: 'sale', docId: 's2' },
          operationKey: 'sold-15',
          offsetAccountId: acct('5100'),
        },
        user,
      ),
    );
    const base = {
      companyId: il,
      amount: '100',
      costDate: '2026-09-12',
      clearingAccountId: acct('5200'),
    };
    await expect(
      run((c) =>
        applyLandedCost(
          c,
          {
            ...base,
            receiptIds: [r1.id, '00000000-0000-4000-8000-000000000000'],
            operationKey: 'lc-bad',
          },
          user,
        ),
      ),
    ).rejects.toThrow(/receipt not found/);
    await expect(
      run((c) =>
        applyLandedCost(
          c,
          { ...base, amount: '1.005', receiptIds: [r1.id], operationKey: 'lc-dec' },
          user,
        ),
      ),
    ).rejects.toThrow(/decimal places/);
    // 5 of 20 on hand: a quarter is capitalized, not half.
    const lc = await run((c) =>
      applyLandedCost(
        c,
        { ...base, receiptIds: [r1.id, r2.id, r1.id], operationKey: 'lc-2' },
        user,
      ),
    );
    expect(lc).toMatchObject({ toInventory: '25', toCogs: '75' });
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
    // Stock transferred away since the receipt: refused.
    const wh9 = await run((c) =>
      createWarehouse(c, { companyId: il, code: 'W9', nameHe: 'מחסן 9', nameEn: 'W9' }),
    );
    await run((c) =>
      transfer(
        c,
        {
          companyId: il,
          itemId: it4,
          fromWarehouseId: wh,
          toWarehouseId: wh9,
          qty: '5',
          date: '2026-09-13',
          operationKey: 'tr-lc2',
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        applyLandedCost(
          c,
          { ...base, costDate: '2026-09-14', receiptIds: [r1.id], operationKey: 'lc-3' },
          user,
        ),
      ),
    ).rejects.toThrow(/transferred or assembled/);
  });
});
