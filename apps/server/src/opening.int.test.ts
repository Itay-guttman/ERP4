import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const send = (name: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `o-${++n}` },
    payload: { companyId: il, ...payload },
  });
const run = async (payload: Record<string, unknown>) => {
  const r = await send('migration.run', { dryRun: false, ...payload });
  if (r.statusCode >= 300) throw new Error(`${r.statusCode} ${r.body}`);
  return (
    r.json() as {
      result: { summary: Record<string, number>; errors: { error: string }[]; missing: string[] };
    }
  ).result;
};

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
    await setupInventory(c, il, { inventory: a('1400'), adjustment: a('5150') });
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('T40 opening balances and delta migration', () => {
  it('opens a company from a source trial balance and open documents; the tie-out is zero', async () => {
    await run({
      source: 'priority',
      target: 'ar.createCustomer',
      keyColumn: 'CUSTNAME',
      mapping: { code: 'CUSTNAME', nameHe: 'CUSTDES', nameEn: 'CUSTDES' },
      constants: { currency: 'ILS' },
      rows: [
        { CUSTNAME: 'C1', CUSTDES: 'לקוח א' },
        { CUSTNAME: 'C2', CUSTDES: 'לקוח ב' },
      ],
    });
    await run({
      source: 'priority',
      target: 'ap.createVendor',
      keyColumn: 'SUPNAME',
      mapping: { code: 'SUPNAME', nameHe: 'SUPDES', nameEn: 'SUPDES' },
      constants: { currency: 'ILS', withholdingStatus: 'exempt' },
      rows: [{ SUPNAME: 'V1', SUPDES: 'ספק' }],
    });
    await run({
      source: 'priority',
      target: 'inv.createItem',
      keyColumn: 'PARTNAME',
      mapping: { sku: 'PARTNAME', nameHe: 'PARTDES', nameEn: 'PARTDES' },
      rows: [{ PARTNAME: 'P1', PARTDES: 'פריט' }],
    });
    await run({
      source: 'priority',
      target: 'inv.createWarehouse',
      keyColumn: 'WARHSNAME',
      mapping: { code: 'WARHSNAME', nameHe: 'WARHSDES', nameEn: 'WARHSDES' },
      rows: [{ WARHSNAME: 'W1', WARHSDES: 'ראשי' }],
    });

    // Open customer invoices by customer code (resolved to ids), one in USD at its original rate.
    const inv = await run({
      source: 'priority',
      target: 'ar.openingInvoice',
      keyColumn: 'IVNUM',
      mapping: {
        customerId: 'CUST',
        sourceDocNo: 'IVNUM',
        issueDate: 'DATE',
        amount: 'OPEN',
        currency: 'CUR',
        rate: 'RATE',
      },
      rows: [
        { IVNUM: 'IV001', CUST: 'C1', DATE: '2026-10-15', OPEN: '1180', CUR: 'ILS', RATE: '' },
        { IVNUM: 'IV002', CUST: 'C2', DATE: '2026-10-20', OPEN: '1000', CUR: 'USD', RATE: '3.6' },
        { IVNUM: 'IV003', CUST: 'NOPE', DATE: '2026-10-20', OPEN: '50', CUR: 'ILS', RATE: '' },
      ],
    });
    expect(inv.summary).toMatchObject({ created: 2, failed: 1 });
    expect(inv.errors[0]?.error).toMatch(/customer "NOPE" not found/);
    await run({
      source: 'priority',
      target: 'ap.openingBill',
      keyColumn: 'BOOK',
      mapping: {
        vendorId: 'SUP',
        vendorInvoiceNo: 'BOOK',
        billDate: 'DATE',
        amount: 'OPEN',
        vatAmount: 'VAT',
        currency: 'CUR',
      },
      rows: [{ BOOK: 'B-9', SUP: 'V1', DATE: '2026-10-25', OPEN: '2360', VAT: '360', CUR: 'ILS' }],
    });
    await run({
      source: 'priority',
      target: 'inv.openingStock',
      keyColumn: 'PARTNAME',
      mapping: { itemId: 'PARTNAME', warehouseId: 'WARHSNAME', qty: 'BAL', unitCost: 'COST' },
      constants: { date: '2026-10-31' },
      rows: [{ PARTNAME: 'P1', WARHSNAME: 'W1', BAL: '10', COST: '50' }],
    });

    // A trial balance with a control account is refused; without control accounts it posts one entry.
    const bad = await send('migration.run', {
      dryRun: false,
      target: 'ledger.openingBalances',
      mapping: { accountCode: 'ACC', debit: 'DR', credit: 'CR' },
      constants: { date: '2026-10-31' },
      rows: [{ ACC: '1300', DR: '4780', CR: '' }],
    });
    expect(bad.statusCode).toBe(422);
    const tb = await run({
      source: 'priority',
      target: 'ledger.openingBalances',
      mapping: { accountCode: 'ACC', debit: 'DR', credit: 'CR' },
      constants: { date: '2026-10-31' },
      rows: [
        { ACC: '1100', DR: '10,000', CR: '' },
        { ACC: '3100', DR: '', CR: '12920' },
      ],
    });
    expect(tb.summary.created).toBe(1);
    const tie = (
      await app.inject({
        method: 'GET',
        url: `/v1/migration/tie-out?companyId=${il}`,
        headers: headers(),
      })
    ).json() as Record<string, unknown>;
    expect(tie).toMatchObject({
      openingClearing: '0.00',
      ar: { gl: '4780.00', subledger: '4780.00', difference: '0.00' },
      ap: { gl: '2360.00', subledger: '2360.00', difference: '0.00' },
      stock: { difference: '0.00' },
    });
    // An opening invoice is collected, not credited.
    const ivs = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/invoices?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { id: string; doc_type: string }[];
    const opening = ivs.find((i) => i.doc_type === 'opening');
    const cn = await send('ar.issueCreditNote', {
      invoiceId: opening?.id,
      issueDate: '2026-11-01',
      reason: 'x',
      amount: '10',
    });
    expect(cn.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('delta runs: unchanged rows are skipped, changed rows update (or are reported), deleted rows are reported', async () => {
    const leads = (rows: Record<string, string>[], fullSet = false) =>
      run({
        source: 'hubspot',
        target: 'crm.lead.create',
        keyColumn: 'ID',
        mapping: { name: 'NAME', email: 'EMAIL' },
        rows,
        fullSet,
      });
    await leads([
      { ID: 'h1', NAME: 'Dana', EMAIL: 'dana@example.com' },
      { ID: 'h2', NAME: 'Avi', EMAIL: 'avi@example.com' },
    ]);
    const again = await leads([
      { ID: 'h1', NAME: 'Dana Levi', EMAIL: 'dana@example.com' },
      { ID: 'h2', NAME: 'Avi', EMAIL: 'avi@example.com' },
    ]);
    expect(again.summary).toMatchObject({ created: 0, replayed: 1, updated: 1 });
    const gone = await leads([{ ID: 'h1', NAME: 'Dana Levi', EMAIL: 'dana@example.com' }], true);
    expect(gone.missing).toEqual(['h2']);
    const custChanged = await run({
      source: 'priority',
      target: 'ar.createCustomer',
      keyColumn: 'CUSTNAME',
      mapping: { code: 'CUSTNAME', nameHe: 'CUSTDES', nameEn: 'CUSTDES' },
      constants: { currency: 'ILS' },
      rows: [{ CUSTNAME: 'C1', CUSTDES: 'שם חדש' }],
    });
    expect(custChanged.summary).toMatchObject({ changed: 1, created: 0 });
  });

  it('review fixes: one opening entry (reverse to correct), foreign balances, keys, normalization, credits, withholding', async () => {
    // A corrected trial balance is refused until the opening entry is reversed.
    const tb2 = {
      source: 'priority',
      target: 'ledger.openingBalances',
      mapping: { accountCode: 'ACC', balance: 'BAL', currency: 'CUR', foreignAmount: 'FX' },
      constants: { date: '2026-10-31' },
    };
    const corrected = [
      { ACC: '1100', BAL: '9,500.00', CUR: '', FX: '' },
      { ACC: '1210', BAL: '3600', CUR: 'USD', FX: '1000' },
      { ACC: '3100', BAL: '(16,020)', CUR: '', FX: '' },
    ];
    const dry = (await send('migration.run', { ...tb2, rows: corrected })).json() as {
      result: { toClearing: string; errors: unknown[] };
    };
    expect(dry.result.errors).toEqual([]);
    expect(dry.result.toClearing).toBe('2920');
    expect(
      (await send('migration.run', { ...tb2, rows: corrected, dryRun: false })).statusCode,
    ).toBe(422);
    expect((await send('ledger.reverseOpeningBalances', { date: '2026-10-31' })).statusCode).toBe(
      201,
    );
    const posted = await run({ ...tb2, rows: corrected });
    expect(posted.summary.created).toBe(1);
    const tie = (
      await app.inject({
        method: 'GET',
        url: `/v1/migration/tie-out?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { openingClearing: string };
    expect(tie.openingClearing).toBe('0.00');
    // The USD bank holds 1,000 USD (revaluation will see it).
    const usd = await db.adminPool.query<{ s: string }>(
      "select sum(l.debit_txn - l.credit_txn) as s from ledger.journal_line l join ledger.account a on a.id = l.account_id where a.company_id = $1 and a.code = '1210'",
      [il],
    );
    expect(Number(usd.rows[0]?.s)).toBe(1000);

    // Duplicate and blank keys are errors, not silent drops; document targets need a key.
    const dup = await run({
      source: 'priority',
      target: 'ar.openingInvoice',
      keyColumn: 'IVNUM',
      mapping: {
        customerId: 'CUST',
        sourceDocNo: 'IVNUM',
        issueDate: 'DATE',
        amount: 'OPEN',
        currency: 'CUR',
        postingDate: 'POST',
      },
      rows: [
        {
          IVNUM: 'IV010',
          CUST: 'C1',
          DATE: '15/10/2026',
          OPEN: '1.234,56',
          CUR: 'ILS',
          POST: '2026-10-31T00:00:00+02:00',
        },
        { IVNUM: 'IV011', CUST: 'C1', DATE: '2026-10-16', OPEN: '10', CUR: 'ILS', POST: '' },
        { IVNUM: 'IV011', CUST: 'C2', DATE: '2026-10-16', OPEN: '20', CUR: 'ILS', POST: '' },
        { IVNUM: '', CUST: 'C2', DATE: '2026-10-16', OPEN: '30', CUR: 'ILS', POST: '' },
      ],
    });
    expect(dup.summary).toMatchObject({ created: 1, failed: 3 });
    const iv = await db.adminPool.query<{ total: string; issue_date: string; posted: string }>(
      "select i.total, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, to_char(e.accounting_date, 'YYYY-MM-DD') as posted from ar.invoice i join ledger.journal_entry e on e.id = i.journal_entry_id where i.source_doc_no = 'IV010'",
    );
    expect(iv.rows[0]).toMatchObject({
      total: '1234.560000',
      issue_date: '2026-10-15',
      posted: '2026-10-31',
    });
    const noKey = await send('migration.run', {
      dryRun: false,
      target: 'ar.openingInvoice',
      mapping: { customerId: 'CUST' },
      rows: [{ CUST: 'C1' }],
    });
    expect(noKey.statusCode).toBe(422);

    // A customer's open credit is an on-account receipt; the subledger still ties.
    expect(
      (
        await send('ar.openingCredit', {
          customerId: (
            await db.adminPool.query<{ id: string }>("select id from ar.customer where code = 'C2'")
          ).rows[0]?.id,
          sourceDocNo: 'RC-1',
          date: '2026-10-31',
          currency: 'ILS',
          amount: '100',
        })
      ).statusCode,
    ).toBe(201);
    const tie2 = (
      await app.inject({
        method: 'GET',
        url: `/v1/migration/tie-out?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { ar: { difference: string } };
    expect(tie2.ar.difference).toBe('0.00');

    // A vendor subject to withholding needs the VAT part of an opening bill.
    const v2 = await send('ap.createVendor', {
      code: 'V9',
      nameHe: 'ספק חייב',
      nameEn: 'Subject vendor',
      currency: 'ILS',
      withholdingStatus: 'subject',
    });
    const vid = (v2.json() as { result: { id: string } }).result.id;
    expect(
      (
        await send('ap.openingBill', {
          vendorId: vid,
          vendorInvoiceNo: 'X-1',
          billDate: '2026-10-01',
          currency: 'ILS',
          amount: '1180',
        })
      ).statusCode,
    ).toBe(422);
  });

  it('a second company can migrate the same source keys', async () => {
    const us = seed.companies.us;
    await withSession(db.pool, { principalId: seed.users.owner, companyIds: [us] }, async (c) => {
      const m = await setupCompanyLedger(c, {
        companyId: us,
        functionalCurrency: 'USD',
        year: 2026,
      });
      const a = (k: string) => m.get(k) as string;
      await setupAr(c, us, {
        ar: a('1300'),
        arForeign: a('1310'),
        sales: a('4100'),
        outputVat: a('2200'),
      });
    });
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/migration.run',
      headers: {
        'x-erp4-user': seed.users.owner,
        'x-erp4-companies': `${il},${us}`,
        'idempotency-key': 'us-1',
      },
      payload: {
        companyId: us,
        dryRun: false,
        source: 'priority',
        target: 'ar.createCustomer',
        keyColumn: 'CUSTNAME',
        mapping: { code: 'CUSTNAME', nameHe: 'CUSTDES', nameEn: 'CUSTDES' },
        constants: { currency: 'USD' },
        rows: [{ CUSTNAME: 'C1', CUSTDES: 'Customer one' }],
      },
    });
    expect((r.json() as { result: { summary: { created: number } } }).result.summary.created).toBe(
      1,
    );
  });

  it('opens the year before go-live so opening balances can sit on its last day', async () => {
    const r = await send('ledger.openYear', { year: 2025 });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ result: { year: 2025, added: 12 } });
    // Again: nothing to add, nothing changed.
    const again = await send('ledger.openYear', { year: 2025 });
    expect(again.json()).toMatchObject({ result: { added: 0 } });
    // Any other year is refused, including chaining back to 2024 now that 2025 is open.
    const chained = await send('ledger.openYear', { year: 2024 });
    expect(chained.statusCode).toBe(422);
    const older = await send('ledger.openYear', { year: 2023 });
    expect(older.statusCode).toBe(422);
    const later = await send('ledger.openYear', { year: 2030 });
    expect(later.statusCode).toBe(422);
    const n = await db.adminPool.query(
      "select count(*)::int as n from ledger.period where company_id = $1 and starts_on between '2025-01-01' and '2025-12-01'",
      [il],
    );
    expect(n.rows[0]?.n).toBe(12);
  });
});
