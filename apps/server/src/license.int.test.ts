import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signLicense } from '@erp4/licensing';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
const configure = () =>
  app.inject({
    method: 'POST',
    url: '/v1/commands/regil.configure',
    headers: { ...headers(), 'idempotency-key': `c-${Math.random()}` },
    payload: { companyId: il, vatNumber: '123456782', environment: 'sandbox' },
  });

beforeAll(async () => {
  process.env['ERP4_LICENSE_ENFORCE'] = '1';
  process.env['ERP4_LICENSE_PUBLIC_KEY'] = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  await app.ready();
});
afterAll(async () => {
  delete process.env['ERP4_LICENSE_ENFORCE'];
  delete process.env['ERP4_LICENSE_PUBLIC_KEY'];
  await app.close();
  await db.drop();
});

describe('ERP4 Custom license gating (ADR-0010)', () => {
  it('without a license, Custom commands answer 402 and Custom data stays readable', async () => {
    const s = await app.inject({ method: 'GET', url: '/v1/license', headers: headers() });
    expect(s.json()).toMatchObject({ mode: 'enforced', state: 'missing' });
    const w = await configure();
    expect(w.statusCode).toBe(402);
    expect(w.json()).toMatchObject({ error: 'license_required' });
    const r = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/status?companyId=${il}`,
      headers: headers(),
    });
    expect(r.statusCode).toBe(200);
  });

  it('refuses a key from another signer; a valid key for the feature opens writes', async () => {
    const foreign = generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const payload = {
      org: 'Test Ltd',
      licenseId: 'T-1',
      features: ['reg-il'],
      issuedAt: '2026-01-01',
      expiresAt: '2099-12-31',
    };
    const bad = await app.inject({
      method: 'PUT',
      url: '/v1/license',
      headers: headers(),
      payload: { key: signLicense(payload, foreign) },
    });
    expect(bad.statusCode).toBe(402);
    const good = await app.inject({
      method: 'PUT',
      url: '/v1/license',
      headers: headers(),
      payload: { key: signLicense(payload, priv) },
    });
    expect(good.json()).toMatchObject({ state: 'valid', org: 'Test Ltd' });
    expect((await configure()).statusCode).not.toBe(402);
    // Not licensed: the Priority connector stays closed.
    const p = await app.inject({
      method: 'POST',
      url: '/v1/commands/priority.connect',
      headers: { ...headers(), 'idempotency-key': 'p-1' },
      payload: { companyId: il, url: 'https://example.invalid', user: 'x', token: 'y' },
    });
    expect(p.statusCode).toBe(402);
  });
});
