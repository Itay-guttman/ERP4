import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import { createItem, createWarehouse, moveIn, setupInventory, valuation } from '@erp4/inventory';
import { createCustomer, setupAr } from '@erp4/ar';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { createSO, deliver, invoiceDeliveries, setupSales } from './sales.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
let customer: string;
let item: string;
let wh: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const bal = async (code: string) =>
  (await run((c) => trialBalance(c, il, '2026-12-31'))).rows.find((r) => r.code === code)
    ?.balance ?? '0.00';

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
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
    await setupInventory(c, il, { inventory: x('1400'), adjustment: x('5150') });
    await setupSales(c, il, { cogs: x('5100') });
    return m;
  });
  customer = await run((c) =>
    createCustomer(c, {
      companyId: il,
      code: 'C1',
      nameHe: 'לקוח',
      nameEn: 'Customer',
      currency: 'ILS',
    }),
  );
  item = await run((c) =>
    createItem(c, { companyId: il, sku: 'SKU-S', nameHe: 'מוצר', nameEn: 'Product' }),
  );
  wh = await run((c) =>
    createWarehouse(c, { companyId: il, code: 'MAIN', nameHe: 'ראשי', nameEn: 'Main' }),
  );
  await run((c) =>
    moveIn(
      c,
      {
        companyId: il,
        itemId: item,
        warehouseId: wh,
        qty: '10',
        value: '1000',
        date: '2026-06-01',
        source: { module: 'test', docType: 'opening', docId: 'o' },
        operationKey: 'open',
        offsetAccountId: a('3100'),
      },
      user,
    ),
  );
});
afterAll(async () => {
  await db.drop();
});

describe('order-to-cash (G4)', () => {
  it('order, partial deliveries at average cost, invoices only for what was delivered', async () => {
    const so = await run((c) =>
      createSO(
        c,
        {
          companyId: il,
          customerId: customer,
          soDate: '2026-07-01',
          operationKey: 'so-1',
          lines: [{ itemId: item, warehouseId: wh, qty: '5', unitPrice: '200' }],
        },
        user,
      ),
    );
    const line = (
      await run((c) =>
        c.query<{ id: string }>('select id from sales.so_line where so_id = $1', [so.id]),
      )
    ).rows[0]?.id as string;
    await expect(
      run((c) =>
        deliver(
          c,
          {
            companyId: il,
            soId: so.id,
            deliveryDate: '2026-06-30',
            operationKey: 'd-early',
            lines: [{ soLineId: line, qty: '1' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/before its order/);
    await expect(
      run((c) =>
        deliver(
          c,
          {
            companyId: il,
            soId: so.id,
            deliveryDate: '2026-07-02',
            operationKey: 'd-over',
            lines: [{ soLineId: line, qty: '6' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than ordered/);
    const d1 = await run((c) =>
      deliver(
        c,
        {
          companyId: il,
          soId: so.id,
          deliveryDate: '2026-07-02',
          operationKey: 'd-1',
          lines: [{ soLineId: line, qty: '3' }],
        },
        user,
      ),
    );
    expect(d1.cost).toBe('300');
    await expect(
      run((c) =>
        invoiceDeliveries(
          c,
          {
            companyId: il,
            issueDate: '2026-07-03',
            operationKey: 'i-over',
            lines: [{ soLineId: line, qty: '4' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/more than was delivered/);
    const i1 = await run((c) =>
      invoiceDeliveries(
        c,
        {
          companyId: il,
          issueDate: '2026-07-03',
          operationKey: 'i-1',
          lines: [{ soLineId: line, qty: '3' }],
        },
        user,
      ),
    );
    expect(i1.total).toBe('708');
    const again = await run((c) =>
      invoiceDeliveries(
        c,
        {
          companyId: il,
          issueDate: '2026-07-03',
          operationKey: 'i-1',
          lines: [{ soLineId: line, qty: '3' }],
        },
        user,
      ),
    );
    expect(again).toEqual({ ...i1, replayed: true });
    await run((c) =>
      deliver(
        c,
        {
          companyId: il,
          soId: so.id,
          deliveryDate: '2026-07-04',
          operationKey: 'd-2',
          lines: [{ soLineId: line, qty: '2' }],
        },
        user,
      ),
    );
    await run((c) =>
      invoiceDeliveries(
        c,
        {
          companyId: il,
          issueDate: '2026-07-05',
          operationKey: 'i-2',
          lines: [{ soLineId: line, qty: '2' }],
        },
        user,
      ),
    );
    expect(await bal('5100')).toBe('500.00');
    expect(await bal('4100')).toBe('-1000.00');
    expect(await bal('1300')).toBe('1180.00');
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
  });

  it('a two-line delivery costs each line at its own average', async () => {
    const item2 = await run((c) =>
      createItem(c, { companyId: il, sku: 'SKU-T', nameHe: 'מוצר 2', nameEn: 'Product 2' }),
    );
    await run((c) =>
      moveIn(
        c,
        {
          companyId: il,
          itemId: item2,
          warehouseId: wh,
          qty: '3',
          value: '100',
          date: '2026-07-06',
          source: { module: 'test', docType: 'opening', docId: 'o2' },
          operationKey: 'open2',
          offsetAccountId: a('3100'),
        },
        user,
      ),
    );
    const so = await run((c) =>
      createSO(
        c,
        {
          companyId: il,
          customerId: customer,
          soDate: '2026-07-06',
          operationKey: 'so-2',
          lines: [
            { itemId: item, warehouseId: wh, qty: '2', unitPrice: '200' },
            { itemId: item2, warehouseId: wh, qty: '1', unitPrice: '50' },
          ],
        },
        user,
      ),
    );
    const lines = (
      await run((c) =>
        c.query<{ id: string; line_no: number }>(
          'select id, line_no from sales.so_line where so_id = $1 order by line_no',
          [so.id],
        ),
      )
    ).rows;
    const d = await run((c) =>
      deliver(
        c,
        {
          companyId: il,
          soId: so.id,
          deliveryDate: '2026-07-07',
          operationKey: 'd-two',
          lines: [
            { soLineId: lines[1]?.id as string, qty: '1' },
            { soLineId: lines[0]?.id as string, qty: '2' },
          ],
        },
        user,
      ),
    );
    const per = await run((c) =>
      c.query<{ so_line_id: string; cost_func: string }>(
        'select so_line_id, cost_func from sales.delivery_line where delivery_id = $1',
        [d.id],
      ),
    );
    const cost = (id: string) => per.rows.find((r) => r.so_line_id === id)?.cost_func;
    expect(Number(cost(lines[0]?.id as string))).toBe(200); // 2 of item at 100
    expect(Number(cost(lines[1]?.id as string))).toBe(33.33); // 1 of item2 at 100/3
    expect((await run((c) => valuation(c, il))).difference).toBe('0.00');
  });
});
