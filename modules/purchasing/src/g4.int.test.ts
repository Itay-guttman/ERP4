import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupAp, createVendor } from '@erp4/ap';
import { createCustomer, setupAr } from '@erp4/ar';
import {
  adjust,
  assemble,
  createItem,
  createWarehouse,
  setBom,
  setupInventory,
  valuation,
} from '@erp4/inventory';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import { createSO, deliver, invoiceDeliveries, setupSales } from '@erp4/sales';
import { createTestDb, seedSynthetic, type TestDb } from '@erp4/testing';
import {
  applyLandedCost,
  createPO,
  matchBill,
  receiveGoods,
  setupPurchasing,
} from './purchasing.ts';

/**
 * Gate G4 end to end: import in USD with landed cost, three-way match, kit assembly from an
 * imported and a local component, and order-to-cash in ILS. Valuation must equal the GL.
 */
let db: TestDb;
let il: string;
let user: string;
let acc: Map<string, string>;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const bal = async (code: string) =>
  (await run((c) => trialBalance(c, il, '2026-12-31'))).rows.find((r) => r.code === code)
    ?.balance ?? '0.00';

beforeAll(async () => {
  db = await createTestDb();
  const seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  acc = await run(async (c) => {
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
    await setupInventory(c, il, {
      inventory: x('1400'),
      adjustment: x('5150'),
      assembly: x('1450'),
    });
    await setupPurchasing(c, il, { grni: x('2150'), priceVariance: x('5150') });
    await setupSales(c, il, { cogs: x('5100') });
    return m;
  });
});
afterAll(async () => {
  await db.drop();
});

describe('gate G4', () => {
  it('USD import with landed cost, match, assembly and ILS sale tie out to the GL', async () => {
    const vendor = await run((c) =>
      createVendor(c, {
        companyId: il,
        code: 'V-US',
        nameHe: 'ספק',
        nameEn: 'US vendor',
        currency: 'USD',
        withholdingStatus: 'exempt',
      }),
    );
    const imp = await run((c) =>
      createItem(c, { companyId: il, sku: 'IMP', nameHe: 'מיובא', nameEn: 'Imported' }),
    );
    const loc = await run((c) =>
      createItem(c, { companyId: il, sku: 'LOC', nameHe: 'מקומי', nameEn: 'Local' }),
    );
    const kit = await run((c) =>
      createItem(c, { companyId: il, sku: 'KIT', nameHe: 'ערכה', nameEn: 'Kit', kind: 'kit' }),
    );
    const wh = await run((c) =>
      createWarehouse(c, { companyId: il, code: 'MAIN', nameHe: 'ראשי', nameEn: 'Main' }),
    );

    // Buy 100 at $10, receive at 3.60 = 3,600; landed cost 400 (all on hand) -> average 40.
    const po = await run((c) =>
      createPO(
        c,
        {
          companyId: il,
          vendorId: vendor,
          poDate: '2026-10-01',
          currency: 'USD',
          operationKey: 'po',
          lines: [{ itemId: imp, warehouseId: wh, qty: '100', unitPrice: '10' }],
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
          receiptDate: '2026-10-05',
          rate: '3.60',
          operationKey: 'rc',
          lines: [{ poLineId: line, qty: '100' }],
        },
        user,
      ),
    );
    expect(rc.value).toBe('3600');
    const lc = await run((c) =>
      applyLandedCost(
        c,
        {
          companyId: il,
          receiptIds: [rc.id],
          amount: '400',
          costDate: '2026-10-06',
          clearingAccountId: a('5200'),
          operationKey: 'lc',
        },
        user,
      ),
    );
    expect(lc).toMatchObject({ toInventory: '400', toCogs: '0' });

    // Bill at 3.70: GRNI clears at 3,600, the 100 difference is FX variance. A second, mismatched bill is refused.
    await run((c) =>
      matchBill(
        c,
        {
          companyId: il,
          vendorId: vendor,
          vendorInvoiceNo: 'INV-1',
          billDate: '2026-10-10',
          rate: '3.70',
          operationKey: 'bill',
          matches: [{ poLineId: line, qty: '100', unitPrice: '10' }],
        },
        user,
      ),
    );
    expect(await bal('2150')).toBe('0.00');
    await expect(
      run((c) =>
        matchBill(
          c,
          {
            companyId: il,
            vendorId: vendor,
            vendorInvoiceNo: 'INV-2',
            billDate: '2026-10-10',
            rate: '3.70',
            operationKey: 'bill-2',
            matches: [{ poLineId: line, qty: '1', unitPrice: '10' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than was received/);

    // Local component 50 at 10; kit = 2 imported + 1 local = 90.
    await run((c) =>
      adjust(
        c,
        {
          companyId: il,
          itemId: loc,
          warehouseId: wh,
          qty: '50',
          direction: 'in',
          unitCost: '10',
          date: '2026-10-11',
          operationKey: 'loc-in',
          reason: 'opening',
        },
        user,
      ),
    );
    await run((c) =>
      setBom(c, {
        companyId: il,
        kitItemId: kit,
        components: [
          { itemId: imp, qtyPer: '2' },
          { itemId: loc, qtyPer: '1' },
        ],
      }),
    );
    const asm = await run((c) =>
      assemble(
        c,
        {
          companyId: il,
          kitItemId: kit,
          warehouseId: wh,
          qty: '20',
          date: '2026-10-12',
          operationKey: 'asm',
        },
        user,
      ),
    );
    expect(asm.value).toBe('1800');

    // Sell 15 kits at 200 in ILS: COGS 1,350, AR 3,540 with 18% VAT.
    const cust = await run((c) =>
      createCustomer(c, {
        companyId: il,
        code: 'C1',
        nameHe: 'לקוח',
        nameEn: 'Customer',
        currency: 'ILS',
      }),
    );
    const so = await run((c) =>
      createSO(
        c,
        {
          companyId: il,
          customerId: cust,
          soDate: '2026-10-13',
          operationKey: 'so',
          lines: [{ itemId: kit, warehouseId: wh, qty: '15', unitPrice: '200' }],
        },
        user,
      ),
    );
    const soLine = (
      await run((c) =>
        c.query<{ id: string }>('select id from sales.so_line where so_id = $1', [so.id]),
      )
    ).rows[0]?.id as string;
    await run((c) =>
      deliver(
        c,
        {
          companyId: il,
          soId: so.id,
          deliveryDate: '2026-10-14',
          operationKey: 'dl',
          lines: [{ soLineId: soLine, qty: '15' }],
        },
        user,
      ),
    );
    await run((c) =>
      invoiceDeliveries(
        c,
        {
          companyId: il,
          issueDate: '2026-10-14',
          operationKey: 'si',
          lines: [{ soLineId: soLine, qty: '15' }],
        },
        user,
      ),
    );

    const v = await run((c) => valuation(c, il));
    // 60 imported x 40 + 30 local x 10 + 5 kits x 90
    expect(v).toMatchObject({ total: '3150.00', difference: '0.00' });
    expect(await bal('1450')).toBe('0.00');
    expect(await bal('5100')).toBe('1350.00');
    expect(await bal('1300')).toBe('3540.00');
  });
});
