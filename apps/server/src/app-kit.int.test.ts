import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { asApp, hashPassword } from './auth.ts';
import { buildApp } from './app.ts';
// The client every ERP4 app starts from (npm create erp4-app).
import { ERP4Client } from '../../../packages/create-erp4-app/template/erp4.js';

/**
 * The starter kit against a real ERP4: an app registers itself, a person approves it, and the
 * app reads and writes through the API with ERP4's rules.
 */
let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let base: string;
let cookie: string;
const PW = 'app kit test pass 9';

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-0123456789';
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: false, port: 3000 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  process.env['ERP4_PUBLIC_URL'] = base;
  await asApp(db.pool, async (c) =>
    c.query('select core.auth_set_password($1,$2)', [seed.users.owner, await hashPassword(PW)]),
  );
  const email = (
    await db.adminPool.query<{ email: string }>('select email from core.app_user where id = $1', [
      seed.users.owner,
    ])
  ).rows[0]?.email;
  const r = await fetch(`${base}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  cookie = String(r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
});
afterAll(async () => {
  delete process.env['ERP4_PUBLIC_URL'];
  await app.close();
  await db.drop();
});

/** A person approves the app in ERP4 (one company, writes directly); returns the redirect back. */
async function approveFor(
  client: ERP4Client,
  a?: { url: string; state: string; verifier?: string },
) {
  const { url, state } = a ?? (await client.authorizeUrl());
  const html = await (await fetch(url, { headers: { cookie } })).text();
  const consent = /name="consent" value="([^"]+)"/.exec(html)?.[1] as string;
  const u = new URL(url);
  const r = await fetch(`${base}/v1/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      consent,
      client_id: u.searchParams.get('client_id') as string,
      redirect_uri: u.searchParams.get('redirect_uri') as string,
      code_challenge: u.searchParams.get('code_challenge') as string,
      state,
      resource: u.searchParams.get('resource') ?? '',
      company: seed.companies.il,
      access: 'direct',
      decision: 'allow',
    }).toString(),
  });
  return new URL(r.headers.get('location') as string);
}

describe('create-erp4-app client', () => {
  it('signs in with OAuth (PKCE), reads and writes as the person who approved it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'erp4-app-'));
    const client = new ERP4Client({
      erp4Url: base,
      appUrl: 'http://localhost:4399',
      appName: 'Kit test',
      clientFile: join(dir, 'client.json'),
    });
    // Without an owner installing it, an app gets no API access.
    const early = await approveFor(client);
    expect(early.searchParams.get('error')).toBe('invalid_target');
    await db.adminPool.query(
      `insert into ui.app_install (company_id, key, manifest, installed_by)
       values ($1, 'kit', $2, $3)`,
      [
        seed.companies.il,
        JSON.stringify({ url: 'http://localhost:4399', access: 'write', name: 'Kit test' }),
        seed.users.owner,
      ],
    );
    const { url, verifier, state } = await client.authorizeUrl();
    // The person sees ERP4's approval page and approves one company, writes directly.
    const page = await fetch(url, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Kit test');
    const consent = /name="consent" value="([^"]+)"/.exec(html)?.[1] as string;
    const u = new URL(url);
    const approve = await fetch(`${base}/v1/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        consent,
        client_id: u.searchParams.get('client_id') as string,
        redirect_uri: u.searchParams.get('redirect_uri') as string,
        code_challenge: u.searchParams.get('code_challenge') as string,
        state,
        resource: u.searchParams.get('resource') ?? '',
        company: seed.companies.il,
        access: 'direct',
        decision: 'allow',
      }).toString(),
    });
    expect([302, 303]).toContain(approve.status);
    const back = new URL(approve.headers.get('location') as string);
    expect(back.origin + back.pathname).toBe('http://localhost:4399/callback');
    expect(back.searchParams.get('state')).toBe(state);

    const tokens = await client.exchange(back.searchParams.get('code') as string, verifier);
    const me = (await client.me(tokens)) as { companyIds: string[] };
    expect(me.companyIds).toEqual([seed.companies.il]);
    const created = (await client.run(tokens, 'ar.createCustomer', seed.companies.il, {
      code: 'KIT1',
      nameHe: 'לקוח מהאפליקציה',
      nameEn: 'Customer from the app',
      currency: 'ILS',
    })) as { result: { id: string } };
    expect(created.result.id).toBeTruthy();
    const customers = (await client.get(tokens, '/v1/ar/customers', seed.companies.il)) as {
      code: string;
    }[];
    expect(customers.map((c) => c.code)).toContain('KIT1');
    // Another company was not approved: refused.
    await expect(client.get(tokens, '/v1/ar/customers', seed.companies.us)).rejects.toThrow();
    // Refresh rotates the tokens and keeps working.
    const next = await client.fresh({ ...tokens, expiresAt: 0 });
    expect(next.access).not.toBe(tokens.access);
    expect(((await client.me(next)) as { companyIds: string[] }).companyIds).toHaveLength(1);

    // The owner removes the app: its API access ends at once.
    const removed = await fetch(`${base}/v1/commands/apps.uninstall`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-erp4-csrf': '1',
        'idempotency-key': 'kit-uninstall',
      },
      body: JSON.stringify({ companyId: seed.companies.il, key: 'kit' }),
    });
    expect(removed.status, await removed.clone().text()).toBe(201);
    await expect(client.me(next)).rejects.toThrow();
  });

  it('removing an app also ends access for a client that wrote its address differently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'erp4-app-'));
    // Same origin as the installed app, written with capitals: it gets the API...
    const sneaky = new ERP4Client({
      erp4Url: base,
      appUrl: 'http://LOCALHOST:4397',
      appName: 'Mixed case',
      clientFile: join(dir, 'client.json'),
    });
    await db.adminPool.query(
      `insert into ui.app_install (company_id, key, manifest, installed_by) values ($1, 'mixed', $2, $3)`,
      [
        seed.companies.il,
        JSON.stringify({ url: 'http://localhost:4397', access: 'write', name: 'Mixed' }),
        seed.users.owner,
      ],
    );
    const a = await sneaky.authorizeUrl();
    const back = await approveFor(sneaky, a);
    const tokens = await sneaky.exchange(back.searchParams.get('code') as string, a.verifier);
    expect(await sneaky.me(tokens)).toBeTruthy();
    // ...and loses it when the app is removed.
    const removed = await fetch(`${base}/v1/commands/apps.uninstall`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-erp4-csrf': '1',
        'idempotency-key': 'mixed-uninstall',
      },
      body: JSON.stringify({ companyId: seed.companies.il, key: 'mixed' }),
    });
    expect(removed.status).toBe(201);
    await expect(sneaky.me(tokens)).rejects.toThrow();
    await expect(sneaky.fresh({ ...tokens, expiresAt: 0 })).rejects.toThrow();
  });

  it('an app whose manifest asks only to read gets no write access', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'erp4-app-'));
    const reader = new ERP4Client({
      erp4Url: base,
      appUrl: 'http://localhost:4398',
      appName: 'Reader',
      clientFile: join(dir, 'client.json'),
    });
    await db.adminPool.query(
      `insert into ui.app_install (company_id, key, manifest, installed_by) values ($1, 'reader', $2, $3)`,
      [
        seed.companies.il,
        JSON.stringify({ url: 'http://localhost:4398', access: 'read', name: 'Reader' }),
        seed.users.owner,
      ],
    );
    const a = await reader.authorizeUrl();
    const back = await approveFor(reader, a);
    const tokens = await reader.exchange(back.searchParams.get('code') as string, a.verifier);
    // The person picked "direct write", but the manifest caps it at read.
    expect(await reader.get(tokens, '/v1/ar/customers', seed.companies.il)).toBeTruthy();
    await expect(
      reader.run(tokens, 'ar.createCustomer', seed.companies.il, {
        code: 'RD1',
        nameHe: 'ק',
        nameEn: 'R',
        currency: 'ILS',
      }),
    ).rejects.toThrow();
  });
});
