import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { ensureDemoCompany } from './db/provision.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
const demo: Record<'he' | 'en' | 'retry', string> = { he: '', en: '', retry: '' };

const as = (companies: string[]) => ({
  'x-erp4-user': seed.users.owner,
  'x-erp4-companies': companies.join(','),
});
const load = (companyId: string) =>
  app.inject({
    method: 'POST',
    url: '/v1/demo/load',
    headers: as([companyId]),
    payload: { companyId },
  });
const get = async <T>(companyId: string, path: string) =>
  (
    await app.inject({
      method: 'GET',
      url: `${path}?companyId=${companyId}`,
      headers: as([companyId]),
    })
  ).json() as T;

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  const c = await db.adminPool.connect();
  try {
    const role = (await c.query<{ id: string }>("select id from core.role where key = 'owner'"))
      .rows[0]?.id as string;
    for (const lang of ['he', 'en'] as const)
      demo[lang] = await ensureDemoCompany(c, {
        realCode: `REAL-${lang.toUpperCase()}`,
        lang,
        ownerUserId: seed.users.owner,
        ownerRoleId: role,
      });
    // A third: its first load started long ago (the server stopped), anchored to 15 March.
    demo.retry = await ensureDemoCompany(c, {
      realCode: 'REAL-RETRY',
      lang: 'en',
      ownerUserId: seed.users.owner,
      ownerRoleId: role,
    });
    await c.query(
      `update core.company set demo_anchor = $2, demo_loader = $3,
         demo_started_at = now() - interval '11 minutes' where id = $1`,
      [demo.retry, `${new Date().getUTCFullYear()}-03-15`, seed.users.owner],
    );
    const member = (
      await c.query<{ id: string }>("select id from core.role where key = 'accountant'")
    ).rows[0]?.id as string;
    await c.query('insert into core.user_role (user_id, role_id, company_id) values ($1,$2,$3)', [
      seed.users.accountant,
      member,
      demo.retry,
    ]);
  } finally {
    c.release();
  }
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('demo company', () => {
  it('loads American sample data in English, through the real commands, once', async () => {
    const r = await load(demo.en);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ loaded: true, created: { customers: 5, salesOrders: 5 } });
    const customers = await get<{ name_en: string }[]>(demo.en, '/v1/ar/customers');
    expect(customers.map((x) => x.name_en)).toContain('Brooklyn Coffee Roasters');
    const people = await get<{ full_name: string }[]>(demo.en, '/v1/e/hr.employee');
    expect(people.map((p) => p.full_name)).toContain('Emily Johnson');
    // Invoices were issued and posted; no Israeli VAT on an American company.
    const invoices = await get<{ total_vat?: string; vat_amount?: string }[]>(
      demo.en,
      '/v1/ar/invoices',
    );
    expect(invoices.length).toBe(3);
    for (const i of invoices) expect(Number(i.total_vat ?? i.vat_amount ?? 0)).toBe(0);
    // Once: a second open does nothing.
    expect((await load(demo.en)).json()).toEqual({ loaded: false });
  });

  it('loads Israeli sample data in Hebrew', async () => {
    expect((await load(demo.he)).json()).toMatchObject({ loaded: true });
    const customers = await get<{ name_he: string }[]>(demo.he, '/v1/ar/customers');
    expect(customers.map((x) => x.name_he)).toContain('קפה נחת בע"מ');
    const people = await get<{ full_name: string }[]>(demo.he, '/v1/e/hr.employee');
    expect(people.map((p) => p.full_name)).toContain('נועה כהן');
  });

  it("a stopped load is finished later by another member, with the first load's dates", async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/demo/load',
      headers: { 'x-erp4-user': seed.users.accountant, 'x-erp4-companies': demo.retry },
      payload: { companyId: demo.retry },
    });
    expect(r.json()).toMatchObject({ loaded: true });
    const pos = await get<{ po_date: string }[]>(demo.retry, '/v1/purch/pos');
    const year = new Date().getUTCFullYear();
    for (const p of pos) expect(p.po_date <= `${year}-03-15`).toBe(true);
    const row = (
      await db.adminPool.query(
        'select demo_loader, demo_loaded_at is not null as done from core.company where id = $1',
        [demo.retry],
      )
    ).rows[0];
    expect(row).toEqual({ demo_loader: seed.users.owner, done: true });
  });

  it('never loads into a real company, and lists real companies before the demo', async () => {
    expect((await load(seed.companies.il)).json()).toEqual({ loaded: false });
    expect(await get<unknown[]>(seed.companies.il, '/v1/ar/customers')).toEqual([]);
    const companies = (
      await app.inject({
        method: 'GET',
        url: `/v1/core/companies?companyId=${seed.companies.il}`,
        headers: as([demo.he, seed.companies.il]),
      })
    ).json() as { id: string; demo: string | null }[];
    expect(companies.map((x) => x.id)).toEqual([seed.companies.il, demo.he]);
    expect(companies[1]?.demo).toBe('he');
  });
});
