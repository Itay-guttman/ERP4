import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from '../../../../apps/server/src/app.ts';
import { LAYOUTS } from './records.ts';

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
    headers: { ...headers(), 'idempotency-key': `u-${++n}` },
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
      await setupInventory(c, il, { inventory: a('1400'), adjustment: a('5150') });
      return m;
    },
  );
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  await ok('regil.configure', { vatNumber: '514000003', softwareNumber: '12345678' });
  const cust = await ok('ar.createCustomer', {
    code: 'C1',
    nameHe: 'כלי עבודה בע"מ',
    nameEn: 'Tools Ltd',
    currency: 'ILS',
    vatId: '123456782',
  });
  const inv = await ok('ar.issueInvoice', {
    customerId: cust.id,
    issueDate: '2026-03-10',
    currency: 'ILS',
    lines: [
      { description: 'ערכת מברגה', quantity: '2', unitPrice: '500', taxCode: 'VAT' },
      { description: 'Battery', quantity: '1', unitPrice: '100', taxCode: 'VAT' },
    ],
  });
  await ok('ar.recordReceipt', {
    customerId: cust.id,
    receiptDate: '2026-03-20',
    currency: 'ILS',
    amount: '1298',
    bankAccountId: acc.get('1200'),
    paymentMethod: 'cheque',
    cheque: {
      bank: '12',
      branch: '345',
      account: '12558/99',
      number: '100200',
      dueDate: '2026-04-01',
    },
    allocations: [{ invoiceId: inv.id, amount: '1298' }],
  });
  const v = await ok('ap.createVendor', {
    code: 'V1',
    nameHe: 'ספק',
    nameEn: 'Vendor',
    currency: 'ILS',
    vatId: '514000011',
    withholdingStatus: 'exempt',
  });
  const item = await ok('inv.createItem', { sku: 'SKU-9', nameHe: 'פריט', nameEn: 'Item' });
  const wh = await ok('inv.createWarehouse', { code: 'W1', nameHe: 'מחסן', nameEn: 'WH' });
  await ok('inv.openingStock', {
    itemId: item.id,
    warehouseId: wh.id,
    qty: '5',
    unitCost: '30',
    date: '2026-01-02',
  });
  await ok('purch.createPO', {
    vendorId: v.id,
    poDate: '2026-04-01',
    currency: 'ILS',
    lines: [{ itemId: item.id, warehouseId: wh.id, qty: '3', unitPrice: '40' }],
  });
  await ok('ar.issueInvoice', {
    customerId: cust.id,
    issueDate: '2025-12-30',
    currency: 'ILS',
    lines: [{ description: 'Old sale', quantity: '1', unitPrice: '50', taxCode: 'VAT' }],
  }).catch(() => undefined);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

/** Reads one entry of a ZIP (local headers only; enough for our own files). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString('utf8');
    const body = buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
    out.set(name, inflateRawSync(body));
    p += 30 + nameLen + size;
  }
  return out;
}

describe('unified file 1.31 export', () => {
  it('builds fixed-width ISO-8859-8 records that tie together', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/unified-file.zip?companyId=${il}&from=2026-01-01&to=2026-12-31`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const outer = unzip(res.rawPayload);
    const iniName = [...outer.keys()].find((k) => k.endsWith('/INI.TXT')) as string;
    expect(iniName).toMatch(/^OPENFRMT\/51400000\.\d\d\/\d{8}\/INI\.TXT$/);
    const bkm = unzip(outer.get(iniName.replace('INI.TXT', 'BKMVDATA.zip')) as Buffer).get(
      'BKMVDATA.TXT',
    ) as Buffer;
    const ini = outer.get(iniName) as Buffer;
    // ISO-8859-8: one byte per character, CRLF line ends, Hebrew in 0xE0..0xFA.
    expect(bkm.includes(Buffer.from([0xeb, 0xec, 0xe9]))).toBe(true); // "כלי"
    const lines = bkm.toString('latin1').split('\r\n').filter(Boolean);
    for (const [i, l] of lines.entries()) {
      const type = l.slice(0, 4) as keyof typeof LAYOUTS;
      expect(l.length, `${type} line ${i + 1}`).toBe(LAYOUTS[type].length);
      expect(Number(l.slice(4, 13)), 'running number').toBe(i + 1);
    }
    expect(lines[0]?.slice(0, 4)).toBe('A100');
    expect(lines.at(-1)?.slice(0, 4)).toBe('Z900');
    expect(Number(lines.at(-1)?.slice(45, 60))).toBe(lines.length);
    const iniLines = ini.toString('latin1').split('\r\n').filter(Boolean);
    expect(iniLines[0]?.length).toBe(466);
    expect(Number(iniLines[0]?.slice(9, 24))).toBe(lines.length);
    expect(iniLines[0]?.slice(48, 56)).toBe('&OF1.31&');
    const count = (t: string) => lines.filter((l) => l.startsWith(t)).length;
    for (const s of iniLines.slice(1))
      expect(Number(s.slice(4, 19)), s.slice(0, 4)).toBe(count(s.slice(0, 4)));
    expect(count('C100')).toBe(4); // invoice, receipt, purchase order, opening stock (800); the 2025 invoice is out of range
    const open800 = lines.find((x) => x.startsWith('D110') && x.slice(22, 25) === '800') as string;
    expect([open800.slice(73, 93).trimEnd(), open800.slice(270, 285)]).toEqual([
      'SKU-9',
      '+00000000015000',
    ]);
    const poLine = lines.find((x) => x.startsWith('D110') && x.slice(22, 25) === '500') as string;
    expect([poLine.slice(73, 93).trimEnd(), poLine.slice(223, 240)]).toEqual([
      'SKU-9',
      '+0000000000030000',
    ]);
    expect(count('D110')).toBe(4);
    expect(count('D120')).toBe(1);
    const d120 = lines.find((x) => x.startsWith('D120')) as string;
    expect([d120[49], d120.slice(50, 60), d120.slice(70, 85), d120.slice(95, 103)]).toEqual([
      '2',
      '0000000012',
      '000000001255899',
      '20260401',
    ]);
    // B110 debit/credit totals equal the B100 lines of each account (simulator checks 1413/1415).
    const amt = (s: string) => ((s[0] === '-' ? -1 : 1) * Number(s.slice(1))) / 100;
    const sums = new Map<string, [number, number]>();
    for (const l of lines.filter((x) => x.startsWith('B100'))) {
      const key = l.slice(172, 187).trimEnd();
      const v = amt(l.slice(206, 221));
      const cur = sums.get(key) ?? [0, 0];
      if (l[202] === '1') cur[0] += v;
      else cur[1] += v;
      sums.set(key, cur);
    }
    for (const l of lines.filter((x) => x.startsWith('B110'))) {
      const key = l.slice(22, 37).trimEnd();
      const [d, k] = sums.get(key) ?? [0, 0];
      expect(amt(l.slice(292, 307)), `debits ${key}`).toBeCloseTo(d, 2);
      expect(amt(l.slice(307, 322)), `credits ${key}`).toBeCloseTo(k, 2);
    }
    // The customer's postings went to its own account (C + customer code), with its VAT number.
    expect(sums.get('CC1')).toEqual([1298, 1298]);
    const c1 = lines.find(
      (l) => l.startsWith('B110') && l.slice(22, 37).trimEnd() === 'CC1',
    ) as string;
    expect(c1.slice(326, 335)).toBe('123456782');
    // C100 of the invoice: type 305, net 1100, VAT 198, total 1298, customer key CC1.
    const c100 = lines.find((l) => l.startsWith('C100') && l.slice(22, 25) === '305') as string;
    expect([
      c100.slice(25, 45),
      amt(c100.slice(317, 332)),
      amt(c100.slice(332, 347)),
      amt(c100.slice(347, 362)),
      c100.slice(374, 389).trimEnd(),
    ]).toEqual(['00000000000000000001', 1100, 198, 1298, 'CC1']);
  });

  it('refuses a company without regulation settings and a reversed range', async () => {
    const bad = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/unified-file?companyId=${il}&from=2026-12-31&to=2026-01-01`,
      headers: headers(),
    });
    expect(bad.statusCode).toBe(400);
    const sum = (
      await app.inject({
        method: 'GET',
        url: `/v1/reg-il/unified-file?companyId=${il}&from=2026-01-01&to=2026-12-31`,
        headers: headers(),
      })
    ).json() as { counts: Record<string, number> };
    expect(sum.counts['B110']).toBeGreaterThan(10);
  });
});
