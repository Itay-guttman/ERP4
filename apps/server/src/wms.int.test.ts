import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { asApp, hashPassword } from './auth.ts';
import { buildApp } from './app.ts';
import { ensureDemoCompany } from './db/provision.ts';

/**
 * The WMS example end to end: a real ERP4, the demo company's data, the app installed from its
 * manifest, and the WMS running as its own process. A "browser" signs in through ERP4's OAuth
 * approval and uses the app's screens.
 */
let db: TestDb;
let seed: SeedResult;
let erp4: FastifyInstance; // the real server (sessions, OAuth)
let admin: FastifyInstance; // the same database, dev identities, for the setup steps
let wms: ChildProcess;
let base: string;
let wmsUrl: string;
let erp4Cookie: string;
let company: string;
const PW = 'wms e2e test pass 3';

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => done(typeof a === 'object' && a ? a.port : 0));
    });
  });
const cookieOf = (r: Response) => String(r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-0123456789';
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  const c = await db.adminPool.connect();
  try {
    const role = (await c.query<{ id: string }>("select id from core.role where key = 'owner'"))
      .rows[0]?.id as string;
    company = await ensureDemoCompany(c, {
      realCode: 'WMS',
      lang: 'en',
      ownerUserId: seed.users.owner,
      ownerRoleId: role,
    });
  } finally {
    c.release();
  }
  erp4 = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: false, port: 3000 });
  await erp4.listen({ port: 0, host: '127.0.0.1' });
  const addr = erp4.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  process.env['ERP4_PUBLIC_URL'] = base;
  admin = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  const as = { 'x-erp4-user': seed.users.owner, 'x-erp4-companies': company };
  const loaded = await admin.inject({
    method: 'POST',
    url: '/v1/demo/load',
    headers: as,
    payload: { companyId: company },
  });
  expect(loaded.json()).toMatchObject({ loaded: true });

  const port = await freePort();
  wmsUrl = `http://127.0.0.1:${port}`;
  const here = fileURLToPath(new URL('.', import.meta.url));
  const appDir = join(here, '../../../examples/wms');
  const manifest = JSON.parse(await readFile(join(appDir, 'erp4-app.json'), 'utf8')) as object;
  const installed = await admin.inject({
    method: 'POST',
    url: '/v1/commands/apps.install',
    headers: { ...as, 'idempotency-key': 'wms-install' },
    payload: { companyId: company, manifest: { ...manifest, url: wmsUrl } },
  });
  expect(installed.statusCode, installed.body).toBe(201);

  wms = spawn(process.execPath, [join(appDir, 'server.js')], {
    cwd: await mkdtemp(join(tmpdir(), 'wms-')),
    env: { ...process.env, PORT: String(port), APP_URL: wmsUrl, ERP4_URL: base },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((ready, fail) => {
    wms.stdout?.on('data', (d: Buffer) => String(d).includes('ERP4 WMS on') && ready());
    wms.on('exit', (code) => fail(new Error(`WMS exited ${code}`)));
  });

  await asApp(db.pool, async (cl) =>
    cl.query('select core.auth_set_password($1,$2)', [seed.users.owner, await hashPassword(PW)]),
  );
  const email = (
    await db.adminPool.query<{ email: string }>('select email from core.app_user where id = $1', [
      seed.users.owner,
    ])
  ).rows[0]?.email;
  const login = await fetch(`${base}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  erp4Cookie = cookieOf(login);
}, 60_000);

afterAll(async () => {
  wms?.kill();
  delete process.env['ERP4_PUBLIC_URL'];
  await admin?.close();
  await erp4?.close();
  await db?.drop();
});

describe('ERP4 WMS example', () => {
  it('signs in through ERP4, lists orders to pick by bin, and writes back to ERP4', async () => {
    // The app asks the person to sign in, and sends them to ERP4.
    const start = await fetch(`${wmsUrl}/login`, { redirect: 'manual' });
    const wmsCookie = cookieOf(start);
    const authorize = start.headers.get('location') as string;
    expect(authorize.startsWith(`${base}/v1/oauth/authorize`)).toBe(true);
    // ERP4 shows its approval page; the person approves the demo company, writes directly.
    const html = await (await fetch(authorize, { headers: { cookie: erp4Cookie } })).text();
    const consent = /name="consent" value="([^"]+)"/.exec(html)?.[1] as string;
    const u = new URL(authorize);
    const approve = await fetch(`${base}/v1/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: erp4Cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        consent,
        client_id: u.searchParams.get('client_id') as string,
        redirect_uri: u.searchParams.get('redirect_uri') as string,
        code_challenge: u.searchParams.get('code_challenge') as string,
        state: u.searchParams.get('state') as string,
        resource: u.searchParams.get('resource') as string,
        company,
        access: 'direct',
        decision: 'allow',
      }).toString(),
    });
    const back = approve.headers.get('location') as string;
    expect(back.startsWith(`${wmsUrl}/callback?`)).toBe(true);
    const cb = await fetch(back, { redirect: 'manual', headers: { cookie: wmsCookie } });
    expect(cb.status).toBe(303);
    // Signing in issues a new session id: the one from before sign-in is worth nothing.
    const session = cookieOf(cb);
    expect(session).not.toBe(wmsCookie);
    const stale = await fetch(`${wmsUrl}/pick`, { headers: { cookie: wmsCookie } });
    expect(await stale.text()).toContain('Sign in with ERP4');
    const get = (path: string) =>
      fetch(`${wmsUrl}${path}`, { headers: { cookie: session } }).then((r) => r.text());

    // Picking: the open orders (one delivered-not-invoiced and invoiced ones are not open).
    const list = await get('/pick');
    expect(list).toContain('Open orders to pick');
    expect(list).toContain('Golden Gate Bakery');
    const soId = /href="\/pick\/([0-9a-f-]{36})"/.exec(list)?.[1] as string;
    const csrf = /name="csrf" value="([^"]+)"/.exec(list)?.[1] as string;
    const detail = await get(`/pick/${soId}`);
    expect(detail).toContain('ESP-100');
    expect(detail).toContain('Start picking');

    // Mark it picked: the app writes ERP4's Pick status column on the order.
    const post = (path: string, data: Record<string, string>) =>
      fetch(`${wmsUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf, ...data }).toString(),
      });
    expect((await post(`/pick/${soId}/status`, { status: 'picked' })).status).toBe(303);
    const so = (
      await db.adminPool.query<{ custom: Record<string, string> }>(
        'select custom from sales.so where id = $1',
        [soId],
      )
    ).rows[0];
    expect(Object.values(so?.custom ?? {})).toContain('picked');
    // A form without the session's CSRF token is refused.
    expect((await post(`/pick/${soId}/status`, { csrf: 'x', status: 'to_pick' })).status).toBe(403);

    // Stock: set an item's bin.
    const stock = await get('/stock');
    const itemId = /action="\/stock\/([0-9a-f-]{36})\/bin"/.exec(stock)?.[1] as string;
    expect((await post(`/stock/${itemId}/bin`, { bin: 'A-01-2' })).status).toBe(303);
    expect(await get('/stock')).toContain('value="A-01-2"');
  }, 60_000);
});
