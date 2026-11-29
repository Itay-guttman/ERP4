import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from '../../../apps/server/src/app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
let acc: Map<string, string>;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const ok = async (name: string, payload: Record<string, unknown>) => {
  const r = await app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `p-${++n}` },
    payload: { companyId: il, ...payload },
  });
  if (r.statusCode >= 300) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  return (r.json() as { result: Record<string, string> }).result;
};

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] = 'test-only-secret-key-1234';
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  acc = await withSession(
    db.pool,
    { principalId: seed.users.owner, companyIds: [il] },
    async (c) => {
      const m = await setupCompanyLedger(c, {
        companyId: il,
        functionalCurrency: 'ILS',
        year: 2026,
      });
      const a = (k: string) => m.get(k) as string;
      await setupAr(c, il, {
        ar: a('1300'),
        arForeign: a('1310'),
        sales: a('4100'),
        outputVat: a('2200'),
      });
      await setupAp(c, il, {
        ap: a('2100'),
        apForeign: a('2110'),
        inputVat: a('1500'),
        nondeductibleVat: a('6150'),
        withholding: a('2300'),
      });
      return m;
    },
  );
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  await ok('regil.configure', { vatNumber: '514000003', softwareNumber: '12345678' });
  const dealer = await ok('ar.createCustomer', {
    code: 'D1',
    nameHe: 'סוחר',
    nameEn: 'Dealer',
    currency: 'ILS',
    vatId: '123456782',
  });
  const priv = await ok('ar.createCustomer', {
    code: 'P1',
    nameHe: 'פרטי',
    nameEn: 'Private',
    currency: 'ILS',
  });
  const big = await ok('ar.issueInvoice', {
    customerId: dealer.id,
    issueDate: '2026-10-05',
    currency: 'ILS',
    lines: [{ description: 'x', quantity: '1', unitPrice: '6000', taxCode: 'VAT' }],
  });
  await db.adminPool.query(
    "update ar.invoice set allocation_number = '20261005123456789012345' where id = $1",
    [big.id],
  );
  await ok('ar.issueInvoice', {
    customerId: priv.id,
    issueDate: '2026-10-07',
    currency: 'ILS',
    lines: [{ description: 'y', quantity: '1', unitPrice: '100', taxCode: 'VAT' }],
  });
  await ok('ar.issueInvoice', {
    customerId: priv.id,
    issueDate: '2026-10-09',
    currency: 'ILS',
    lines: [{ description: 'z', quantity: '1', unitPrice: '200', taxCode: 'VAT' }],
  });
  await ok('ar.issueCreditNote', {
    invoiceId: big.id,
    issueDate: '2026-10-20',
    netAmount: '1000',
    reason: 'return',
  });
  const foreign = await ok('ar.createCustomer', {
    code: 'F1',
    nameHe: 'לקוח חו"ל',
    nameEn: 'Foreign Co',
    currency: 'USD',
  });
  await ok('ar.issueInvoice', {
    customerId: foreign.id,
    issueDate: '2026-10-12',
    currency: 'USD',
    rate: '3.5',
    lines: [{ description: 'export', quantity: '1', unitPrice: '1000', taxCode: 'ZERO' }],
  });
  await ok('ar.issueInvoice', {
    customerId: dealer.id,
    issueDate: '2026-11-01',
    currency: 'ILS',
    lines: [{ description: 'next month', quantity: '1', unitPrice: '50', taxCode: 'VAT' }],
  });
  const v = await ok('ap.createVendor', {
    code: 'V1',
    nameHe: 'ספק',
    nameEn: 'Vendor',
    currency: 'ILS',
    vatId: '514000011',
    withholdingStatus: 'exempt',
  });
  const noVat = await ok('ap.createVendor', {
    code: 'V2',
    nameHe: 'ספק בלי מספר',
    nameEn: 'No VAT id',
    currency: 'ILS',
    withholdingStatus: 'exempt',
  });
  await ok('ap.recordBill', {
    vendorId: v.id,
    vendorInvoiceNo: 'A-77',
    billDate: '2026-10-10',
    currency: 'ILS',
    lines: [
      {
        description: 'rent',
        expenseAccountId: acc.get('6150') ?? acc.get('5150'),
        amount: '1000',
        taxCode: 'VAT',
      },
      {
        description: 'computer',
        expenseAccountId: acc.get('1400'),
        amount: '2000',
        taxCode: 'VAT',
      },
    ],
  });
  await ok('ap.recordBill', {
    vendorId: noVat.id,
    vendorInvoiceNo: 'B-1',
    billDate: '2026-10-11',
    currency: 'ILS',
    lines: [
      { description: 'misc', expenseAccountId: acc.get('5150'), amount: '100', taxCode: 'VAT' },
    ],
  });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('PCN874 (VAT detailed report)', () => {
  it('builds the O header, S/L/T records and X; the header ties to the records', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/pcn874.txt?companyId=${il}&period=202610`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const lines = res.body.split('\r\n').filter(Boolean);
    const [o, ...rest] = lines;
    const x = rest.pop() as string;
    expect(o).toHaveLength(131);
    expect(x).toBe('X514000003');
    for (const l of rest) expect(l, l).toHaveLength(60);
    // Sales: invoice 6000 (+1080 VAT), private 100 and 200 aggregated in L, credit -1000 (-180).
    const s = rest.filter((l) => l[0] === 'S');
    expect(s.map((l) => [l.slice(1, 10), l.slice(31, 40), l[40], l.slice(41, 51)])).toEqual([
      ['123456782', '000001080', '+', '0000006000'],
      ['123456782', '000000180', '-', '0000001000'],
    ]);
    expect(s[0]?.slice(51, 60)).toBe('789012345'); // last 9 of the allocation number
    const l = rest.find((r) => r[0] === 'L') as string;
    expect([l.slice(22, 31), l.slice(31, 40), l.slice(41, 51)]).toEqual([
      '000000002',
      '000000054',
      '0000000300',
    ]);
    const y = rest.find((r) => r[0] === 'Y') as string;
    expect([y.slice(1, 10), y.slice(31, 40), y.slice(41, 51)]).toEqual([
      '999999999',
      '000000000',
      '0000003500',
    ]);
    const t = rest.filter((r) => r[0] === 'T');
    expect(t).toHaveLength(1); // the vendor without a VAT number is a warning, not a record
    expect([t[0]?.slice(1, 10), t[0]?.slice(22, 31), t[0]?.slice(31, 40)]).toEqual([
      '514000011',
      '000000077',
      '000000540',
    ]);
    // Header: taxable 6000-1000+300 = 5300, VAT 1080-180+54 = 954; export 3500 zero-rated; input other 180, equipment 360; pay 954-540 = 414.
    expect(o?.slice(0, 17)).toBe('O5140000032026101');
    expect([
      o?.slice(26, 37),
      o?.slice(38, 47),
      o?.slice(69, 78),
      o?.slice(79, 90),
      o?.slice(91, 100),
      o?.slice(101, 110),
      o?.slice(110, 119),
      o?.[119],
      o?.slice(120, 131),
    ]).toEqual([
      '00000005300',
      '000000954',
      '000000004',
      '00000003500',
      '000000180',
      '000000360',
      '000000001',
      '+',
      '00000000414',
    ]);
    const sum = (
      await app.inject({
        method: 'GET',
        url: `/v1/reg-il/pcn874?companyId=${il}&period=202610`,
        headers: headers(),
      })
    ).json() as { warnings: string[] };
    expect(sum.warnings.some((w) => w.includes('B-1'))).toBe(true);
  });

  it('refuses a bad period', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/pcn874?companyId=${il}&period=202613`,
      headers: headers(),
    });
    expect(r.statusCode).toBe(422);
  });
});
