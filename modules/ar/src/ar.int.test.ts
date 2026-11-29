import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger, trialBalance } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import {
  applyReceipt,
  aging,
  createCustomer,
  issueCreditNote,
  issueInvoice,
  openBalance,
  recordReceipt,
  setupAr,
} from './ar.ts';

let db: TestDb;
let seed: SeedResult;
let acc: Map<string, string>;
let il: string;
let user: string;
let ilsCustomer: string;
let usdCustomer: string;
const run = <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> =>
  withSession(db.pool, { principalId: user, companyIds: [il] }, fn);
const a = (code: string) => acc.get(code) as string;
const tbBalance = async (code: string, asOf = '2026-12-31') =>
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
  await run((c) =>
    setupAr(c, il, { ar: a('1300'), arForeign: a('1310'), sales: a('4100'), outputVat: a('2200') }),
  );
  ilsCustomer = await run((c) =>
    createCustomer(c, {
      companyId: il,
      code: 'C-IL',
      nameHe: 'לקוח שקלי',
      nameEn: 'ILS customer',
      currency: 'ILS',
    }),
  );
  usdCustomer = await run((c) =>
    createCustomer(c, {
      companyId: il,
      code: 'C-US',
      nameHe: 'לקוח דולרי',
      nameEn: 'USD customer',
      currency: 'USD',
      termsDays: 60,
    }),
  );
});
afterAll(async () => {
  await db.drop();
});

describe('AR (G3)', () => {
  it('a NIS tax invoice posts Dr AR / Cr sales / Cr VAT 18%', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          issueDate: '2026-06-01',
          currency: 'ILS',
          operationKey: 'inv-ils-1',
          lines: [
            { description: 'מוצר א', quantity: '3', unitPrice: '100', taxCode: 'VAT' },
            { description: 'שירות', quantity: '1', unitPrice: '33.33', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    expect(inv).toMatchObject({ docNo: 1, vat: '60', total: '393.33' });
    expect(await tbBalance('1300')).toBe('393.33');
    expect(await tbBalance('2200')).toBe('-60.00');
    expect(await tbBalance('4100')).toBe('-333.33');
  });

  it('a USD invoice paid in two parts books realized FX and closes at zero', async () => {
    // $1,000 + VAT at 3.60 = $1,180 = ₪4,248. Paid $500 at 3.70 and $680 at 3.50.
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          issueDate: '2026-06-02',
          currency: 'USD',
          rate: '3.60',
          operationKey: 'inv-usd-1',
          lines: [
            { description: 'Export goods', quantity: '10', unitPrice: '100', taxCode: 'VAT' },
          ],
        },
        user,
      ),
    );
    expect(inv.total).toBe('1180');
    const r1 = await run((c) =>
      recordReceipt(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          receiptDate: '2026-06-20',
          currency: 'USD',
          rate: '3.70',
          amount: '500.00',
          bankAccountId: a('1210'),
          operationKey: 'rcp-usd-1',
          allocations: [{ invoiceId: inv.id, amount: '500.00' }],
        },
        user,
      ),
    );
    expect(r1.realizedFx).toBe('50'); // 500 x (3.70 - 3.60)
    const r2 = await run((c) =>
      recordReceipt(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          receiptDate: '2026-07-10',
          currency: 'USD',
          rate: '3.50',
          amount: '680.00',
          bankAccountId: a('1210'),
          operationKey: 'rcp-usd-2',
          allocations: [{ invoiceId: inv.id, amount: '680.00' }],
        },
        user,
      ),
    );
    expect(r2.realizedFx).toBe('-68'); // 680 x (3.50 - 3.60)
    const { open } = await run((c) => openBalance(c, inv.id));
    expect(open.toFixed(2)).toBe('0.00');
    expect(await tbBalance('1310')).toBe('0.00'); // AR foreign control account fully settled
    expect(await tbBalance('4900')).toBe('-50.00');
    expect(await tbBalance('6900')).toBe('68.00');
  });

  it('refuses over-allocation and cross-customer allocation', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          issueDate: '2026-06-05',
          currency: 'ILS',
          operationKey: 'inv-ils-2',
          lines: [{ description: 'x', quantity: '1', unitPrice: '100', taxCode: 'VAT' }],
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        recordReceipt(
          c,
          {
            companyId: il,
            customerId: ilsCustomer,
            receiptDate: '2026-06-06',
            currency: 'ILS',
            amount: '500',
            bankAccountId: a('1200'),
            operationKey: 'rcp-over',
            allocations: [{ invoiceId: inv.id, amount: '200' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/exceeds the open balance/);
    await expect(
      run((c) =>
        recordReceipt(
          c,
          {
            companyId: il,
            customerId: usdCustomer,
            receiptDate: '2026-06-06',
            currency: 'ILS',
            amount: '10',
            bankAccountId: a('1200'),
            operationKey: 'rcp-x',
            allocations: [{ invoiceId: inv.id, amount: '10' }],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/another customer/);
  });

  it('a credit note reverses part of an invoice and reduces its open balance; posted invoices are immutable', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          issueDate: '2026-06-07',
          currency: 'ILS',
          operationKey: 'inv-ils-3',
          lines: [{ description: 'returnable', quantity: '2', unitPrice: '500', taxCode: 'VAT' }],
        },
        user,
      ),
    );
    const cn = await run((c) =>
      issueCreditNote(
        c,
        {
          companyId: il,
          invoiceId: inv.id,
          issueDate: '2026-06-08',
          netAmount: '500',
          operationKey: 'cn-1',
          reason: 'return',
        },
        user,
      ),
    );
    expect(cn).toMatchObject({ docNo: 1, total: '590', vat: '90' });
    const { open } = await run((c) => openBalance(c, inv.id));
    expect(open.toFixed()).toBe('590');
    await expect(
      run((c) => c.query('update ar.invoice set total = 0 where id = $1', [inv.id])),
    ).rejects.toThrow(/immutable/);
  });

  it('aging lists open items; the AR subledger equals the control accounts', async () => {
    const rows = await run((c) => aging(c, il, '2026-12-31'));
    const ilsOpen = rows
      .filter((r) => r.currency === 'ILS')
      .reduce((s, r) => s.plus(r.open), new Decimal(0));
    expect(ilsOpen.toFixed(2)).toBe(await tbBalance('1300'));
  });

  it('the same invoice twice in one receipt is counted once against its open balance', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          issueDate: '2026-06-10',
          currency: 'ILS',
          operationKey: 'inv-dup',
          lines: [{ description: 'd', quantity: '1', unitPrice: '100', taxCode: 'EXEMPT' }],
        },
        user,
      ),
    );
    await expect(
      run((c) =>
        recordReceipt(
          c,
          {
            companyId: il,
            customerId: ilsCustomer,
            receiptDate: '2026-06-11',
            currency: 'ILS',
            amount: '200',
            bankAccountId: a('1200'),
            operationKey: 'rcp-dup',
            allocations: [
              { invoiceId: inv.id, amount: '100' },
              { invoiceId: inv.id, amount: '100' },
            ],
          },
          user,
        ),
      ),
    ).rejects.toThrow(/exceeds the open balance/);
  });

  it('settling a USD invoice at an odd rate in parts leaves no crumbs on the control account', async () => {
    const before = await tbBalance('1310');
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          issueDate: '2026-06-12',
          currency: 'USD',
          rate: '3.605',
          operationKey: 'inv-odd',
          lines: [{ description: 'odd', quantity: '1', unitPrice: '1.00', taxCode: 'EXEMPT' }],
        },
        user,
      ),
    );
    for (const [i, d] of ['2026-06-13', '2026-06-14'].entries()) {
      await run((c) =>
        recordReceipt(
          c,
          {
            companyId: il,
            customerId: usdCustomer,
            receiptDate: d,
            currency: 'USD',
            rate: '3.605',
            amount: '0.50',
            bankAccountId: a('1210'),
            operationKey: `rcp-odd-${i}`,
            allocations: [{ invoiceId: inv.id, amount: '0.50' }],
          },
          user,
        ),
      );
    }
    expect(await tbBalance('1310')).toBe(before);
  });

  it('unallocated money stays visible as a negative open item and can be applied later', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          issueDate: '2026-06-15',
          currency: 'USD',
          rate: '3.60',
          operationKey: 'inv-later',
          lines: [{ description: 'l', quantity: '1', unitPrice: '100', taxCode: 'EXEMPT' }],
        },
        user,
      ),
    );
    const r = await run((c) =>
      recordReceipt(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          receiptDate: '2026-06-16',
          currency: 'USD',
          rate: '3.80',
          amount: '100.00',
          bankAccountId: a('1210'),
          operationKey: 'rcp-onacct',
        },
        user,
      ),
    );
    const mid = await run((c) => aging(c, il, '2026-06-30'));
    expect(mid.find((x) => x.id === r.id)?.open).toBe('-100.00');
    const applied = await run((c) =>
      applyReceipt(
        c,
        {
          companyId: il,
          receiptId: r.id,
          invoiceId: inv.id,
          amount: '100.00',
          applyDate: '2026-06-20',
          operationKey: 'apply-1',
        },
        user,
      ),
    );
    expect(applied.realizedFx).toBe('20'); // 100 x (3.80 - 3.60)
    const after = await run((c) => aging(c, il, '2026-06-30'));
    expect(after.find((x) => x.id === r.id)).toBeUndefined();
    expect(after.find((x) => x.id === inv.id)).toBeUndefined();
  });

  it('on-account money applied in pieces leaves no functional crumbs, and retries do not double-apply', async () => {
    const before = await tbBalance('1310');
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          issueDate: '2026-06-21',
          currency: 'USD',
          rate: '3.333',
          operationKey: 'inv-crumb',
          lines: [{ description: 'c', quantity: '1', unitPrice: '1.00', taxCode: 'EXEMPT' }],
        },
        user,
      ),
    );
    const r = await run((c) =>
      recordReceipt(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          receiptDate: '2026-06-22',
          currency: 'USD',
          rate: '3.333',
          amount: '1.00',
          bankAccountId: a('1210'),
          operationKey: 'rcp-crumb',
          allocations: [{ invoiceId: inv.id, amount: '0.50' }],
        },
        user,
      ),
    );
    const req = {
      companyId: il,
      receiptId: r.id,
      invoiceId: inv.id,
      amount: '0.50',
      applyDate: '2026-06-23',
      operationKey: 'apply-crumb',
    };
    await run((c) => applyReceipt(c, req, user));
    const retry = await run((c) => applyReceipt(c, req, user));
    expect(retry.replayed).toBe(true);
    expect(await tbBalance('1310')).toBe(before);
  });

  it('a credit note can close a foreign invoice after several partial receipts', async () => {
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: usdCustomer,
          issueDate: '2026-06-24',
          currency: 'USD',
          rate: '3.335',
          operationKey: 'inv-cn-close',
          lines: [{ description: 'k', quantity: '1', unitPrice: '1.00', taxCode: 'VAT' }],
        },
        user,
      ),
    );
    for (let i = 0; i < 6; i++) {
      await run((c) =>
        recordReceipt(
          c,
          {
            companyId: il,
            customerId: usdCustomer,
            receiptDate: '2026-06-25',
            currency: 'USD',
            rate: '3.335',
            amount: '0.01',
            bankAccountId: a('1210'),
            operationKey: `rcp-cn-${i}`,
            allocations: [{ invoiceId: inv.id, amount: '0.01' }],
          },
          user,
        ),
      );
    }
    const { open } = await run((c) => openBalance(c, inv.id));
    // Credit the rest of the net amount; VAT is prorated from the invoice.
    const net = open.dividedBy('1.18').toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
    await run((c) =>
      issueCreditNote(
        c,
        {
          companyId: il,
          invoiceId: inv.id,
          issueDate: '2026-06-26',
          netAmount: net,
          operationKey: 'cn-close',
          reason: 'close',
        },
        user,
      ),
    );
  });

  it('aging dates applications by when they happened', async () => {
    const r = await run((c) =>
      recordReceipt(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          receiptDate: '2026-11-01',
          currency: 'ILS',
          amount: '50',
          bankAccountId: a('1200'),
          operationKey: 'rcp-nov',
        },
        user,
      ),
    );
    const inv = await run((c) =>
      issueInvoice(
        c,
        {
          companyId: il,
          customerId: ilsCustomer,
          issueDate: '2026-12-01',
          currency: 'ILS',
          operationKey: 'inv-dec',
          lines: [{ description: 'dec', quantity: '1', unitPrice: '50', taxCode: 'EXEMPT' }],
        },
        user,
      ),
    );
    await run((c) =>
      applyReceipt(
        c,
        {
          companyId: il,
          receiptId: r.id,
          invoiceId: inv.id,
          amount: '50',
          applyDate: '2026-12-05',
          operationKey: 'apply-dec',
        },
        user,
      ),
    );
    const nov = await run((c) => aging(c, il, '2026-11-30'));
    expect(nov.find((x) => x.id === r.id)?.open).toBe('-50.00');
    const dec = await run((c) => aging(c, il, '2026-12-31'));
    expect(dec.find((x) => x.id === r.id)).toBeUndefined();
  });

  it('50 invoices issued in parallel get gapless numbers', async () => {
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        run((c) =>
          issueInvoice(
            c,
            {
              companyId: il,
              customerId: ilsCustomer,
              issueDate: '2026-09-01',
              currency: 'ILS',
              operationKey: `par-${i}`,
              lines: [{ description: 'p', quantity: '1', unitPrice: '10', taxCode: 'VAT' }],
            },
            user,
          ),
        ),
      ),
    );
    const nos = await run((c) =>
      c.query<{ doc_no: string }>(
        "select doc_no from ar.invoice where doc_type = 'tax_invoice' order by doc_no",
      ),
    );
    const list = nos.rows.map((r) => Number(r.doc_no));
    expect(list).toEqual(Array.from({ length: list.length }, (_, i) => i + 1));
  }, 60_000);
});
