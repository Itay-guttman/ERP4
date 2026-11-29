import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { suggestMapping } from './migration.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const cmd = async (name: string, payload: Record<string, unknown>) => {
  const r = await app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `m-${++n}` },
    payload: { companyId: il, ...payload },
  });
  if (r.statusCode >= 300) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  return (r.json() as { result: Record<string, unknown> }).result;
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
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

// Rows as a Priority CUSTOMERS export would give them.
const PRIORITY_CUSTOMERS = [
  { CUSTNAME: 'C1001', CUSTDES: 'כלי עבודה בע"מ', VATNUM: '514123456', PHONE: '03-5551234' },
  { CUSTNAME: 'C1002', CUSTDES: 'חומרי בניין צפון', VATNUM: '', PHONE: '' },
  { CUSTNAME: '', CUSTDES: 'ללא קוד', VATNUM: '', PHONE: '' },
];

describe('migration engine', () => {
  it('maps Priority and Hebrew headers automatically', () => {
    expect(
      suggestMapping(['CUSTNAME', 'CUSTDES', 'VATNUM'], ['code', 'nameHe', 'nameEn', 'vatId']),
    ).toEqual({
      code: 'CUSTNAME',
      nameHe: 'CUSTDES',
      // One name column serves both languages.
      nameEn: 'CUSTDES',
      vatId: 'VATNUM',
    });
    expect(
      suggestMapping(['מספר לקוח', 'שם לקוח', 'מספר עוסק'], ['code', 'nameHe', 'nameEn', 'vatId']),
    ).toMatchObject({ code: 'מספר לקוח', nameHe: 'שם לקוח', vatId: 'מספר עוסק' });
    expect(suggestMapping(['שם', 'אימייל', 'טלפון'], ['name', 'email', 'phone'])).toEqual({
      name: 'שם',
      email: 'אימייל',
      phone: 'טלפון',
    });
  });

  it('dry run reports bad rows; the real run creates; a re-run creates nothing twice', async () => {
    const s = (await cmd('migration.suggest', {
      target: 'ar.createCustomer',
      headers: Object.keys(PRIORITY_CUSTOMERS[0] as object),
    })) as {
      mapping: Record<string, string>;
    };
    const mapping = { ...s.mapping, nameEn: 'CUSTDES' };
    const base = {
      source: 'priority',
      target: 'ar.createCustomer',
      mapping,
      constants: { currency: 'ILS' },
      keyColumn: 'CUSTNAME',
      rows: PRIORITY_CUSTOMERS,
    };
    const dry = (await cmd('migration.run', base)) as {
      summary: { valid: number; failed: number };
    };
    expect(dry.summary).toMatchObject({ valid: 2, failed: 1 });
    const real = (await cmd('migration.run', {
      ...base,
      rows: PRIORITY_CUSTOMERS.slice(0, 2),
      dryRun: false,
    })) as { summary: { created: number } };
    expect(real.summary.created).toBe(2);
    const again = (await cmd('migration.run', {
      ...base,
      rows: PRIORITY_CUSTOMERS.slice(0, 2),
      dryRun: false,
    })) as {
      summary: { created: number; replayed: number };
    };
    expect(again.summary).toMatchObject({ created: 0, replayed: 2 });
    const customers = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/customers?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { code: string }[];
    expect(customers.map((c) => c.code).sort()).toEqual(['C1001', 'C1002']);
    const jobs = (
      await app.inject({
        method: 'GET',
        url: `/v1/migration/jobs?companyId=${il}`,
        headers: headers(),
      })
    ).json() as unknown[];
    expect(jobs.length).toBe(2);
  });

  it('imports CRM leads from a spreadsheet with Hebrew headers', async () => {
    const rows = [
      { שם: 'דנה לוי', אימייל: 'dana@example.com', חברה: 'לוי בע"מ' },
      { שם: 'אבי כהן', אימייל: 'not-an-email', חברה: '' },
    ];
    const s = (await cmd('migration.suggest', {
      target: 'crm.lead.create',
      headers: Object.keys(rows[0] as object),
    })) as { mapping: Record<string, string> };
    const r = (await cmd('migration.run', {
      target: 'crm.lead.create',
      mapping: s.mapping,
      rows,
      dryRun: false,
    })) as {
      summary: { created: number; failed: number };
    };
    expect(r.summary).toMatchObject({ created: 1, failed: 1 });
  });
});

describe('Excel migration: what to export, and recognizing each sheet', () => {
  it('recognizes customers, items, open invoices and a trial balance from sheet names and headers', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/migration/detect',
      headers: headers(),
      payload: {
        companyId: il,
        sheets: [
          { name: 'לקוחות', headers: ['מספר לקוח', 'שם', 'מספר עוסק', 'מטבע'] },
          { name: 'Sheet2', headers: ['SKU', 'Description', 'Unit'] },
          { name: 'גיול לקוחות', headers: ['לקוח', 'מספר חשבונית', 'תאריך', 'יתרה', 'מטבע'] },
          { name: 'מאזן בוחן', headers: ['חשבון', 'חובה', 'זכות'] },
          { name: 'notes', headers: ['foo', 'bar'] },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
    const s = (
      r.json() as { sheets: { sheet: string; target: string | null; keyColumn: string | null }[] }
    ).sheets;
    const by = Object.fromEntries(s.map((x) => [x.sheet, x]));
    expect(by['לקוחות']?.target).toBe('ar.createCustomer');
    expect(by['לקוחות']?.keyColumn).toBe('מספר לקוח');
    expect(by['Sheet2']?.target).toBe('inv.createItem');
    expect(by['גיול לקוחות']?.target).toBe('ar.openingInvoice');
    expect(by['מאזן בוחן']?.target).toBe('ledger.openingBalances');
    expect(by['notes']?.target).toBeNull();
    const g = await app.inject({
      method: 'GET',
      url: '/v1/migration/guide?source=priority',
      headers: headers(),
    });
    const steps = (g.json() as { steps: { target: string; required: boolean }[] }).steps;
    expect(steps.filter((x) => x.required).length).toBeGreaterThan(5);
  });

  it('a whole-import check accepts customers that an earlier sheet creates; a load does not', async () => {
    const base = {
      source: 'excel:test',
      target: 'ar.openingInvoice',
      mapping: {
        customerId: 'cust',
        sourceDocNo: 'no',
        issueDate: 'date',
        amount: 'amount',
        currency: 'ccy',
      },
      keyColumn: 'no',
      rows: [{ cust: 'NEW-CUST-9', no: 'INV-9', date: '2026-01-01', amount: '100', ccy: 'ILS' }],
    };
    const alone = (await cmd('migration.run', { ...base, dryRun: true })) as {
      summary: { failed: number };
    };
    expect(alone.summary.failed).toBe(1);
    const together = (await cmd('migration.run', {
      ...base,
      dryRun: true,
      coming: { customer: ['NEW-CUST-9'] },
    })) as { summary: { failed: number }; errors: { message: string }[] };
    expect(together.errors).toEqual([]);
    const load = (await cmd('migration.run', {
      ...base,
      dryRun: false,
      coming: { customer: ['NEW-CUST-9'] },
    })) as { summary: { failed: number } };
    expect(load.summary.failed).toBe(1);
  });
});
