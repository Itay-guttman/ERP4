import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const headers = (company = il) => ({
  'x-erp4-user': seed.users.owner,
  'x-erp4-companies': company,
});
let n = 0;
const send = (name: string, payload: Record<string, unknown>, company = il) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(company), 'idempotency-key': `a-${++n}` },
    payload: { companyId: company, ...payload },
  });

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  await withSession(db.pool, { principalId: seed.users.owner, companyIds: [il] }, async (c) => {
    const m = await setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 });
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
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  expect(
    (
      await send('ar.createCustomer', {
        code: '100001',
        nameHe: 'לקוח מפריוריטי',
        nameEn: 'Priority customer',
        currency: 'ILS',
      })
    ).statusCode,
  ).toBe(201);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const doc = (total: string) => ({
  type: '305',
  number: 'IN25000001',
  date: '2025-03-01',
  partyKey: '100001',
  partyName: 'לקוח מפריוריטי',
  vatId: '012345678',
  currency: 'ILS',
  amountBeforeVat: '1000.00',
  vat: '180.00',
  total,
  lines: [{ item: 'SRV', description: 'שירות', qty: '1.0000', price: '1000.00', total: '1000.00' }],
});

describe('the archive of the previous system', () => {
  it('loads past documents with their lines, linked to the customer; loading again updates', async () => {
    const r1 = await send('arch.importDocuments', {
      source: 'priority',
      documents: [doc('1180.00')],
    });
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ result: { created: 1, updated: 0, linked: 1 } });
    // The next wave brings the same document again: it is updated, not added.
    const r2 = await send('arch.importDocuments', {
      source: 'priority',
      documents: [doc('1190.00')],
    });
    expect(r2.json()).toMatchObject({ result: { created: 0, updated: 1 } });
    const list = await app.inject({
      method: 'GET',
      url: `/v1/f/arch.document?companyId=${il}`,
      headers: headers(),
    });
    const rows = list.json() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      number: 'IN25000001',
      doc_type_name: 'חשבונית מס',
      // The screen names the type by code in the app's language (forms.ts options).
      doc_type: '305',
      total: '1190.00',
      vat_id: '012345678',
    });
    expect(rows[0]?.['customer_id']).toBeTruthy();
    const lines = await app.inject({
      method: 'GET',
      url: `/v1/f/arch.document_line?companyId=${il}&parentField=document_id&parentId=${String(rows[0]?.['id'])}`,
      headers: headers(),
    });
    expect(lines.json()).toMatchObject([{ description: 'שירות', line_total: '1000.00' }]);
    // Nothing reached the books.
    const posted = await db.adminPool.query(
      "select 1 from ledger.journal_entry where company_id = $1 and source_module = 'arch'",
      [il],
    );
    expect(posted.rowCount).toBe(0);
  });

  it('loads journal lines once by entry and line, linked to accounts and customers', async () => {
    const lines = [
      {
        entry: '77',
        line: 1,
        date: '2025-03-01',
        account: '100001',
        side: 'debit',
        amount: '1180.00',
      },
      {
        entry: '77',
        line: 2,
        date: '2025-03-01',
        account: '4100',
        side: 'credit',
        amount: '1000.00',
      },
      {
        entry: '77',
        line: 3,
        date: '2025-03-01',
        account: 'NOPE',
        side: 'credit',
        amount: '180.00',
      },
    ];
    const r1 = await send('arch.importJournal', { source: 'priority', lines });
    expect(r1.json()).toMatchObject({ result: { created: 3, updated: 0, linked: 2 } });
    const r2 = await send('arch.importJournal', { source: 'priority', lines });
    expect(r2.json()).toMatchObject({ result: { created: 0, updated: 3 } });
    const rows = (
      await app.inject({
        method: 'GET',
        url: `/v1/f/arch.journal_line?companyId=${il}`,
        headers: headers(),
      })
    ).json() as Record<string, unknown>[];
    expect(rows).toHaveLength(3);
  });

  it('another company cannot load into or read this archive', async () => {
    const us = seed.companies.us;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/arch.importDocuments',
      headers: { ...headers(us), 'idempotency-key': 'x-1' },
      payload: { companyId: il, source: 'priority', documents: [doc('1.00')] },
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    const other = await app.inject({
      method: 'GET',
      url: `/v1/f/arch.document?companyId=${us}`,
      headers: headers(us),
    });
    expect(other.json()).toEqual([]);
  });
});
