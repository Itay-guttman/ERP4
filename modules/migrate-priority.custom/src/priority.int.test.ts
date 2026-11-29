import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from '../../../apps/server/src/app.ts';
import { entityUrl, setFetcher } from './odata.ts';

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
    headers: { ...headers(), 'idempotency-key': `p-${++n}` },
    payload: { companyId: il, ...payload },
  });

// A Priority stand-in: CUSTOMERS in two pages via @odata.nextLink; a wrong password is refused.
const ROOT = 'https://priority.example.com/odata/Priority/tabula.ini/demo/';
const seen: string[] = [];
setFetcher(async (url, init) => {
  seen.push(url);
  const ok =
    init.headers['authorization'] === `Basic ${Buffer.from('api:right').toString('base64')}`;
  if (!ok) return { status: 401, json: async () => ({}) };
  // After the last page a real server returns an empty page.
  if (url.includes('%24skip')) return { status: 200, json: async () => ({ value: [] }) };
  if (url.includes('page=2'))
    return {
      status: 200,
      json: async () => ({ value: [{ CUSTNAME: 'C3', CUSTDES: 'לקוח שלישי', VATNUM: null }] }),
    };
  return {
    status: 200,
    json: async () => ({
      value: [
        { CUSTNAME: 'C1', CUSTDES: 'כלי עבודה בע"מ', VATNUM: '514123456' },
        { CUSTNAME: 'C2', CUSTDES: 'חומרי בניין', VATNUM: '' },
      ],
      '@odata.nextLink': `${ROOT}CUSTOMERS?page=2`,
    }),
  };
});

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] = 'test-only-secret-key-1234';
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

describe('Priority connector', () => {
  it('builds OData URLs', () => {
    expect(
      entityUrl(ROOT, 'CUSTOMERS', {
        select: ['CUSTNAME', 'CUSTDES'],
        orderby: 'CUSTNAME',
        top: 500,
        skip: 500,
      }),
    ).toBe(
      `${ROOT}CUSTOMERS?%24select=CUSTNAME%2CCUSTDES&%24orderby=CUSTNAME&%24top=500&%24skip=500`,
    );
  });

  it('connects (refusing wrong credentials), dry-runs, imports all pages, and re-runs without duplicates', async () => {
    const wrong = await send('priority.connect', {
      serviceRoot: ROOT,
      auth: 'basic',
      username: 'api',
      secret: 'wrong',
    });
    expect(wrong.statusCode).toBe(422);
    expect(
      (
        await send('priority.connect', {
          serviceRoot: ROOT,
          auth: 'basic',
          username: 'api',
          secret: 'right',
        })
      ).statusCode,
    ).toBe(201);
    const stored = await db.adminPool.query<{ secret_sealed: string }>(
      'select secret_sealed from prio.connection',
    );
    expect(stored.rows[0]?.secret_sealed).not.toContain('right');
    const dry = (await send('priority.import', { plan: 'customers' })).json() as {
      result: { read: number; summary: { valid: number } };
    };
    expect(dry.result).toMatchObject({ read: 3, summary: { valid: 3 } });
    const real = (await send('priority.import', { plan: 'customers', dryRun: false })).json() as {
      result: { summary: { created: number } };
    };
    expect(real.result.summary.created).toBe(3);
    const again = (await send('priority.import', { plan: 'customers', dryRun: false })).json() as {
      result: { summary: { created: number; replayed: number } };
    };
    expect(again.result.summary).toMatchObject({ created: 0, replayed: 3 });
    const customers = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/customers?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { code: string; vat_id: string | null }[];
    expect(customers.map((c) => c.code).sort()).toEqual(['C1', 'C2', 'C3']);
    expect(seen.some((u) => u.includes('%24select=CUSTNAME'))).toBe(true);
  });

  it('refuses when the server ignores $skip (repeats page one)', async () => {
    const { readAll } = await import('./odata.ts');
    setFetcher(async () => ({
      status: 200,
      json: async () => ({ value: [{ CUSTNAME: 'A1' }, { CUSTNAME: 'A2' }] }),
    }));
    await expect(
      readAll(ROOT, { kind: 'token', secret: 't' }, 'CUSTOMERS', {
        orderby: 'CUSTNAME',
        pageSize: 2,
      }),
    ).rejects.toThrow(/same rows again/);
  });
});
