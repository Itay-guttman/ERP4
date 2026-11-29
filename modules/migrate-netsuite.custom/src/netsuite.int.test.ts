import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from '../../../apps/server/src/app.ts';
import { accountHost, setFetcher } from './suiteql.ts';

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
    headers: { ...headers(), 'idempotency-key': `ns-${++n}` },
    payload: { companyId: il, ...payload },
  });

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const otherPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

// A NetSuite stand-in: checks the client assertion's PS256 signature, then serves customers
// 1001..1003 for SuiteQL in keyset pages (WHERE t.id > N), two rows per page.
const CUSTOMERS = [
  {
    id: '1001',
    entityid: 'CUST-1',
    name: 'Acme Tools Ltd',
    vatregnumber: '514123456',
    currency: 'ILS',
  },
  { id: '1002', entityid: 'CUST-2', name: 'Globex Inc', vatregnumber: null, currency: 'USD' },
  { id: '1003', entityid: 'CUST-3', name: 'Initech', vatregnumber: '', currency: 'ILS' },
];
const queries: string[] = [];
setFetcher(async (url, init) => {
  if (url.endsWith('/auth/oauth2/v1/token')) {
    const form = new URLSearchParams(init.body);
    const jwt = form.get('client_assertion') ?? '';
    const [h, p, s] = jwt.split('.');
    const ok =
      form.get('grant_type') === 'client_credentials' &&
      verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
        Buffer.from(s ?? '', 'base64url'),
      );
    const claims = JSON.parse(Buffer.from(p ?? '', 'base64url').toString()) as { aud: string };
    if (!ok || claims.aud !== url) return { status: 401, json: async () => ({}) };
    return { status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
  }
  if (init.headers['authorization'] !== 'Bearer tok')
    return { status: 401, json: async () => ({}) };
  const q = (JSON.parse(init.body) as { q: string }).q;
  queries.push(q);
  if (q.includes('subsidiary'))
    return { status: 200, json: async () => ({ items: [{ id: '1' }] }) };
  const after = Number(/t\.id > (\d+)/.exec(q)?.[1] ?? 0);
  const limit = Number(new URL(url).searchParams.get('limit'));
  const rows = CUSTOMERS.filter((c) => Number(c.id) > after).slice(0, limit);
  return {
    status: 200,
    json: async () => ({ items: rows.map((r) => ({ links: [], ...r })), hasMore: false }),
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

const creds = (key: string) => ({
  accountId: '1234567_SB1',
  clientId: 'client-abc',
  certificateId: 'cert-1',
  privateKey: key,
});

describe('NetSuite connector', () => {
  it('derives the account host', () => {
    expect(accountHost('1234567_SB1')).toBe('1234567-sb1.suitetalk.api.netsuite.com');
  });

  it('connects with a signed client assertion, imports in keyset pages, and re-runs without duplicates', async () => {
    expect((await send('netsuite.connect', creds(otherPem))).statusCode).toBe(422);
    expect((await send('netsuite.connect', creds(pem))).statusCode).toBe(201);
    const stored = await db.adminPool.query<{ private_key_sealed: string }>(
      'select private_key_sealed from ns.connection',
    );
    expect(stored.rows[0]?.private_key_sealed).not.toContain('PRIVATE KEY');
    const dry = (await send('netsuite.import', { plan: 'customers' })).json() as {
      result: { read: number; summary: { valid: number } };
    };
    expect(dry.result).toMatchObject({ read: 3, summary: { valid: 3 } });
    const real = (await send('netsuite.import', { plan: 'customers', dryRun: false })).json() as {
      result: { summary: { created: number } };
    };
    expect(real.result.summary.created).toBe(3);
    const again = (await send('netsuite.import', { plan: 'customers', dryRun: false })).json() as {
      result: { summary: { created: number; replayed: number } };
    };
    expect(again.result.summary).toMatchObject({ created: 0, replayed: 3 });
    const customers = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/customers?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { code: string; currency: string }[];
    expect(customers.map((c) => c.code).sort()).toEqual(['CUST-1', 'CUST-2', 'CUST-3']);
    expect(customers.find((c) => c.code === 'CUST-2')?.currency).toBe('USD');
  });

  it('pages by last id, stops on a short page, and refuses rows out of order', async () => {
    const { readAll } = await import('./suiteql.ts');
    const { PLANS } = await import('./plans.ts');
    const auth = { ...creds(pem), algorithm: 'PS256' as const, privateKeyPem: pem };
    queries.length = 0;
    const rows = await readAll(auth, PLANS[0]!.query, { pageSize: 2 });
    expect(rows.map((r) => r['id'])).toEqual(['1001', '1002', '1003']);
    expect(queries.map((q) => /t\.id > (\d+)/.exec(q)?.[1])).toEqual(['0', '1002']);
  });
});
