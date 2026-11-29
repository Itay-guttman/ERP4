import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import { setupAr } from '@erp4/ar';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { apAging, createVendor, payBills, recordBill, setupAp } from './ap.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
let ilsVendor: string;
let usdVendor: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const bal = async (code: string, asOf = '2026-12-31') =>
  (await run((c) => trialBalance(c, il, asOf))).rows.find((r) => r.code === code)?.balance ??
  '0.00';

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  user = seed.users.owner;
  acc = await run((c) =>
    setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 }),
  );
  // AR setup seeds the dated tax codes (VAT 18%) used by AP too.
  await run((c) =>
    setupAr(c, il, { ar: a('1300'), arForeign: a('1310'), sales: a('4100'), outputVat: a('2200') }),
  );
  await run((c) =>
    setupAp(c, il, {
      ap: a('2100'),
      apForeign: a('2110'),
      inputVat: a('1500'),
      nondeductibleVat: a('6150'),
      withholding: a('2300'),
    }),
  );
  ilsVendor = await run((c) =>
    createVendor(c, {
      companyId: il,
      code: 'V-IL',
      nameHe: 'ספק מקומי',
      nameEn: 'Local vendor',
      currency: 'ILS',
      withholdingStatus: 'subject',
      withholdingRate: '5',
      withholdingValidUntil: '2026-12-31',
    }),
  );
  usdVendor = await run((c) =>
    createVendor(c, {
      companyId: il,
      code: 'V-US',
      nameHe: 'ספק חו"ל',
      nameEn: 'Foreign vendor',
      currency: 'USD',
      withholdingStatus: 'exempt',
      withholdingRate: '0',
      withholdingValidUntil: '2030-12-31',
    }),
  );
});
afterAll(async () => {
  await db.drop();
});

describe('AP (G3)', () => {
  it('above the threshold, input VAT is deductible only with an allocation number', async () => {
    // ₪6,000 + VAT on 2026-07-01: threshold ₪5,000 (from 1.6.2026).
    const without = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'A-1',
          billDate: '2026-07-01',
          currency: 'ILS',
          operationKey: 'bill-a1',
          lines: [
            { description: 'stock', expenseAccountId: a('1400'), amount: '6000', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    expect(without.vatDeductible).toBe(false);
    expect(await bal('6150')).toBe('1080.00');
    const withNo = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'A-2',
          billDate: '2026-07-01',
          currency: 'ILS',
          allocationNumber: '123456789',
          operationKey: 'bill-a2',
          lines: [
            { description: 'stock', expenseAccountId: a('1400'), amount: '6000', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    expect(withNo.vatDeductible).toBe(true);
    expect(await bal('1500')).toBe('1080.00');
    // Below the threshold no number is needed.
    const small = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'A-3',
          billDate: '2026-07-01',
          currency: 'ILS',
          operationKey: 'bill-a3',
          lines: [
            { description: 'office', expenseAccountId: a('6100'), amount: '1000', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    expect(small.vatDeductible).toBe(true);
  });

  it('the same vendor invoice cannot be recorded twice; a retry with the same key returns the original', async () => {
    const req = {
      companyId: il,
      vendorId: ilsVendor,
      vendorInvoiceNo: 'B-1',
      billDate: '2026-07-02',
      currency: 'ILS',
      operationKey: 'bill-b1',
      lines: [{ description: 'x', expenseAccountId: a('6100'), amount: '100', taxCode: 'VAT' }],
    };
    const first = await run((c) => recordBill(c, req, user));
    const retry = await run((c) => recordBill(c, req, user));
    expect(retry).toEqual({ ...first, replayed: true });
    await expect(
      run((c) => recordBill(c, { ...req, operationKey: 'bill-b1-again' }, user)),
    ).rejects.toThrow();
  });

  it('golden case: $100 bill at 3.60 paid at 3.70 books a ₪10 realized loss and closes the payable', async () => {
    const bill = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: usdVendor,
          vendorInvoiceNo: 'US-100',
          billDate: '2026-03-01',
          currency: 'USD',
          rate: '3.60',
          operationKey: 'bill-us100',
          lines: [
            {
              description: 'import',
              expenseAccountId: a('5200'),
              amount: '100.00',
              taxCode: 'EXEMPT',
            },
          ],
        },
        user,
      ),
    );
    const pay = await run((c) =>
      payBills(
        c,
        {
          companyId: il,
          vendorId: usdVendor,
          paymentDate: '2026-03-10',
          currency: 'USD',
          rate: '3.70',
          bankAccountId: a('1210'),
          operationKey: 'pay-us100',
          allocations: [{ billId: bill.id, amount: '100.00' }],
        },
        user,
      ),
    );
    expect(pay.realizedFx).toBe('10');
    expect(await bal('2110')).toBe('0.00');
    expect(await bal('6900')).toBe('10.00');
  });

  it('withholds at the certificate rate, or the dated default when the certificate expired', async () => {
    const bill = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'W-1',
          billDate: '2026-08-01',
          currency: 'ILS',
          operationKey: 'bill-w1',
          lines: [
            {
              description: 'service',
              expenseAccountId: a('6100'),
              amount: '1000',
              taxCode: 'EXEMPT',
            },
          ],
        },
        user,
      ),
    );
    const p = await run((c) =>
      payBills(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          paymentDate: '2026-08-05',
          currency: 'ILS',
          bankAccountId: a('1200'),
          operationKey: 'pay-w1',
          allocations: [{ billId: bill.id, amount: '1000' }],
        },
        user,
      ),
    );
    expect(p.withholding).toBe('50');
    const expired = await run((c) =>
      createVendor(c, {
        companyId: il,
        code: 'V-EXP',
        nameHe: 'ספק',
        nameEn: 'Expired cert',
        currency: 'ILS',
        withholdingStatus: 'subject',
        withholdingRate: '5',
        withholdingValidUntil: '2026-01-31',
      }),
    );
    const b2 = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: expired,
          vendorInvoiceNo: 'W-2',
          billDate: '2026-08-01',
          currency: 'ILS',
          operationKey: 'bill-w2',
          lines: [
            {
              description: 'service',
              expenseAccountId: a('6100'),
              amount: '1000',
              taxCode: 'EXEMPT',
            },
          ],
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        payBills(
          c,
          {
            companyId: il,
            vendorId: expired,
            paymentDate: '2026-08-05',
            currency: 'ILS',
            bankAccountId: a('1200'),
            operationKey: 'pay-w2-noconfirm',
            allocations: [{ billId: b2.id, amount: '1000' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/not verified/);
    const p2 = await run((c) =>
      payBills(
        c,
        {
          companyId: il,
          vendorId: expired,
          paymentDate: '2026-08-05',
          currency: 'ILS',
          bankAccountId: a('1200'),
          operationKey: 'pay-w2',
          confirmUnverifiedWithholding: true,
          allocations: [{ billId: b2.id, amount: '1000' }],
        },
        user,
      ),
    );
    expect(p2.withholding).toBe('300');
    expect(p2.withholdingSource).toBe('default_unverified');
    expect(await bal('2300')).toBe('-350.00');
  });

  it("refuses over-payment, another vendor's bill, and payments dated before the bill", async () => {
    const bill = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'O-1',
          billDate: '2026-09-01',
          currency: 'ILS',
          operationKey: 'bill-o1',
          lines: [
            { description: 'o', expenseAccountId: a('6100'), amount: '100', taxCode: 'EXEMPT' },
          ],
        },
        user,
      ),
    );
    const base = {
      companyId: il,
      vendorId: ilsVendor,
      paymentDate: '2026-09-02',
      currency: 'ILS',
      bankAccountId: a('1200'),
    };
    await expect(
      run((c) =>
        payBills(
          c,
          {
            ...base,
            operationKey: 'p-o1',
            allocations: [
              { billId: bill.id, amount: '60' },
              { billId: bill.id, amount: '60' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/open balance/);
    await expect(
      run((c) =>
        payBills(
          c,
          {
            ...base,
            vendorId: usdVendor,
            operationKey: 'p-o2',
            allocations: [{ billId: bill.id, amount: '10' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/another vendor/);
    await expect(
      run((c) =>
        payBills(
          c,
          {
            ...base,
            paymentDate: '2026-08-31',
            operationKey: 'p-o3',
            allocations: [{ billId: bill.id, amount: '10' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/before its bill/);
  });

  it('withholding is on the amount before VAT, including partial payments', async () => {
    // ₪1,000 + 18% VAT = ₪1,180 with a 5% certificate: withhold ₪50 in total, not ₪59.
    const bill = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'WV-1',
          billDate: '2026-10-01',
          currency: 'ILS',
          operationKey: 'bill-wv1',
          lines: [
            { description: 'service', expenseAccountId: a('6100'), amount: '1000', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    const p1 = await run((c) =>
      payBills(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          paymentDate: '2026-10-05',
          currency: 'ILS',
          bankAccountId: a('1200'),
          operationKey: 'pay-wv1a',
          allocations: [{ billId: bill.id, amount: '590' }],
        },
        user,
      ),
    );
    const p2 = await run((c) =>
      payBills(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          paymentDate: '2026-10-06',
          currency: 'ILS',
          bankAccountId: a('1200'),
          operationKey: 'pay-wv1b',
          allocations: [{ billId: bill.id, amount: '590' }],
        },
        user,
      ),
    );
    expect(new Decimal(p1.withholding).plus(p2.withholding).toFixed()).toBe('50');
  });

  it('reusing an operation key for a different payment is a conflict', async () => {
    const bill = await run((c) =>
      recordBill(
        c,
        {
          companyId: il,
          vendorId: ilsVendor,
          vendorInvoiceNo: 'K-1',
          billDate: '2026-10-10',
          currency: 'ILS',
          operationKey: 'bill-k1',
          lines: [
            { description: 'k', expenseAccountId: a('6100'), amount: '100', taxCode: 'EXEMPT' },
          ],
        },
        user,
      ),
    );
    const base = {
      companyId: il,
      vendorId: ilsVendor,
      paymentDate: '2026-10-11',
      currency: 'ILS',
      bankAccountId: a('1200'),
      operationKey: 'pay-k1',
    };
    await run((c) =>
      payBills(c, { ...base, allocations: [{ billId: bill.id, amount: '40' }] }, user),
    );
    await expect(
      run((c) => payBills(c, { ...base, allocations: [{ billId: bill.id, amount: '50' }] }, user)),
    ).rejects.toThrow(/different payment/);
  });

  it('a vendor must declare a withholding status', async () => {
    await expect(
      run((c) =>
        createVendor(c, {
          companyId: il,
          code: 'V-NOSTAT',
          nameHe: 'ספק',
          nameEn: 'No status',
          currency: 'ILS',
        } as never),
      ),
    ).rejects.toThrow();
  });

  it('aging equals the AP control accounts', async () => {
    const rows = await run((c) => apAging(c, il, '2026-12-31'));
    const ils = rows
      .filter((r) => r.currency === 'ILS')
      .reduce((s, r) => s.plus(r.open), new Decimal(0));
    expect(ils.neg().toFixed(2)).toBe(await bal('2100'));
  });
});
