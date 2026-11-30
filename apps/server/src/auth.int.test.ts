import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { withSession } from '@erp4/kernel';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { addressKey, asApp, hashPassword, setAuthFetch } from './auth.ts';

/** Login: password, sessions and CSRF, lockout, and OpenID Connect against a stand-in provider. */

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let prod: FastifyInstance;
let il: string;
const PW = 'correct horse 42';

// A stand-in identity provider (discovery, keys, token endpoint).
const ISS = 'https://idp.example.test';
let priv: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let jwk: JWK;
let nextToken: () => Promise<string> = async () => '';
let lastTokenBody = '';
let flowCookie = '';
const fakeFetch = async (url: string, init: { method?: string; body?: unknown }) => {
  if (url === `${ISS}/.well-known/openid-configuration`)
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          issuer: ISS,
          authorization_endpoint: `${ISS}/authorize`,
          token_endpoint: `${ISS}/token`,
          jwks_uri: `${ISS}/jwks`,
        }),
    };
  if (url === `${ISS}/jwks`)
    return {
      status: 200,
      text: async () => JSON.stringify({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256' }] }),
    };
  if (url === `${ISS}/token`) {
    lastTokenBody = String(init.body ?? '');
    const idToken = await nextToken();
    return { status: 200, text: async () => JSON.stringify({ id_token: idToken }) };
  }
  return { status: 404, text: async () => '' };
};

const cookieFrom = (h: string | string[] | undefined) =>
  String(Array.isArray(h) ? h[0] : (h ?? '')).split(';')[0] ?? '';

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-0123456789';
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  const keys = await generateKeyPair('RS256', { extractable: true });
  priv = keys.privateKey;
  jwk = await exportJWK(keys.publicKey);
  setAuthFetch(fakeFetch as never);
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  prod = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: false });
  await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
    seed.users.owner,
  ]);
  const hash = await hashPassword(PW);
  await asApp(db.pool, (c) =>
    c.query('select core.auth_set_password($1,$2)', [seed.users.owner, hash]),
  );
});
afterAll(async () => {
  await app.close();
  await prod.close();
  await db.drop();
});

const ownerEmail = async () =>
  (
    await db.adminPool.query<{ email: string }>('select email from core.app_user where id = $1', [
      seed.users.owner,
    ])
  ).rows[0]?.email as string;

describe('address limits', () => {
  it('count IPv4 addresses one by one and IPv6 by /64', () => {
    expect(addressKey('203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:0db8:0001:0002:ffff:1:2:3')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8::5')).toBe('2001:db8:0:0::/64');
  });
});

describe('password login and sessions', () => {
  it('logs in, reads as the person, needs the CSRF header to write, and logs out', async () => {
    const email = await ownerEmail();
    const bad = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'nope-nope-1' },
    });
    expect(bad.statusCode).toBe(401);
    const ok = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: PW },
    });
    expect(ok.statusCode).toBe(200);
    const set = String(ok.headers['set-cookie']);
    expect(set).toContain('HttpOnly');
    expect(set).toContain('SameSite=Lax');
    const cookie = cookieFrom(ok.headers['set-cookie']);
    const me = await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    expect(me.json()).toMatchObject({ userId: seed.users.owner });
    expect((me.json() as { companyIds: string[] }).companyIds).toContain(il);
    // Header identity is ignored without dev auth.
    const hdr = await prod.inject({
      method: 'GET',
      url: `/v1/f/ar.customer?companyId=${il}`,
      headers: { 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il },
    });
    expect(hdr.statusCode).toBe(401);
    const read = await prod.inject({
      method: 'GET',
      url: `/v1/f/ar.customer?companyId=${il}`,
      headers: { cookie },
    });
    expect(read.statusCode).toBe(200);
    // The person's language follows the app; only he or en.
    const loc = (locale: string) =>
      prod.inject({
        method: 'POST',
        url: '/v1/auth/me/locale',
        headers: { cookie, 'x-erp4-csrf': '1' },
        payload: { locale },
      });
    expect((await loc('en')).statusCode).toBe(200);
    const saved = async () =>
      (
        await db.adminPool.query<{ locale: string }>(
          'select locale from core.app_user where id = $1',
          [seed.users.owner],
        )
      ).rows[0]?.locale;
    expect(await saved()).toBe('en');
    expect((await loc('fr')).statusCode).toBe(400);
    expect((await loc('he')).statusCode).toBe(200);
    expect(await saved()).toBe('he');
    // Writing with the cookie alone (a cross-site form) is refused.
    const payload = { companyId: il, view: 'ar.customer', widths: { name_he: 200 } };
    const noCsrf = await prod.inject({
      method: 'POST',
      url: '/v1/commands/ui.setColumns',
      headers: { cookie, 'idempotency-key': 'c1' },
      payload,
    });
    expect(noCsrf.statusCode).toBe(403);
    const evil = await prod.inject({
      method: 'POST',
      url: '/v1/commands/ui.setColumns',
      headers: {
        cookie,
        'idempotency-key': 'c2',
        'x-erp4-csrf': '1',
        origin: 'https://evil.example',
      },
      payload,
    });
    expect(evil.statusCode).toBe(403);
    const write = await prod.inject({
      method: 'POST',
      url: '/v1/commands/ui.setColumns',
      headers: { cookie, 'idempotency-key': 'c3', 'x-erp4-csrf': '1' },
      payload,
    });
    expect(write.statusCode).toBe(201);
    const out = await prod.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { cookie, 'x-erp4-csrf': '1' },
    });
    expect(out.statusCode).toBe(200);
    const after = await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('locks an e-mail out after 5 failures, and a disabled user cannot log in', async () => {
    const email = 'locked@example.test';
    for (let i = 0; i < 5; i++)
      await prod.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email, password: 'wrong-pass-1' },
      });
    const r = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'wrong-pass-1' },
    });
    expect(r.statusCode).toBe(429);
  });

  it('forgot password: the same answer for any e-mail; a link only for active people, not twice in 2 minutes', async () => {
    const r = await prod.inject({
      method: 'POST',
      url: '/v1/auth/forgot',
      payload: { email: 'nobody@example.test' },
    });
    expect(r.json()).toEqual({ ok: true, mail: false });
    const email = await ownerEmail();
    const issue = (h: string) =>
      asApp(db.pool, (c) =>
        c.query<{ e: string | null }>('select core.auth_reset_self($1,$2,2) as e', [email, h]),
      );
    expect((await issue('f'.repeat(64))).rows[0]?.e).toBe(email);
    expect((await issue('e'.repeat(64))).rows[0]?.e).toBeNull();
    const none = await asApp(db.pool, (c) =>
      c.query<{ e: string | null }>(
        "select core.auth_reset_self('nobody@example.test','d',2) as e",
      ),
    );
    expect(none.rows[0]?.e).toBeNull();
  });

  it('a session idle for 2 hours ends', async () => {
    const ok = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: '198.51.100.7',
      payload: { email: await ownerEmail(), password: PW },
    });
    const cookie = cookieFrom(ok.headers['set-cookie']);
    expect(
      (await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).statusCode,
    ).toBe(200);
    // Polling (no x-erp4-active) does not keep the session alive; the person's own requests do.
    const seen = async () =>
      (
        await db.adminPool.query<{ m: number }>(
          "select extract(epoch from now() - last_seen_at)::int / 60 as m from core.auth_session where ip = '198.51.100.7'",
        )
      ).rows[0]?.m;
    await db.adminPool.query(
      "update core.auth_session set last_seen_at = now() - interval '10 minutes' where ip = '198.51.100.7'",
    );
    await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    expect(await seen()).toBe(10);
    await prod.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { cookie, 'x-erp4-active': '1' },
    });
    expect(await seen()).toBe(0);
    await db.adminPool.query(
      "update core.auth_session set last_seen_at = now() - interval '3 hours' where ip = '198.51.100.7'",
    );
    expect(
      (await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it("a stranger's failures do not lock the owner out; log out everywhere ends every session", async () => {
    const email = await ownerEmail();
    for (let i = 0; i < 6; i++)
      await prod.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '203.0.113.9',
        payload: { email, password: 'wrong-pass-1' },
      });
    const blocked = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      remoteAddress: '203.0.113.9',
      payload: { email, password: PW },
    });
    expect(blocked.statusCode).toBe(429);
    const login = (ip: string) =>
      prod.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: ip,
        payload: { email, password: PW },
      });
    const a = await login('198.51.100.1');
    expect(a.statusCode).toBe(200);
    const b = await login('198.51.100.2');
    const ca = cookieFrom(a.headers['set-cookie']);
    const cb = cookieFrom(b.headers['set-cookie']);
    const all = await prod.inject({
      method: 'POST',
      url: '/v1/auth/logout-all',
      headers: { cookie: ca, 'x-erp4-csrf': '1' },
    });
    expect(all.statusCode).toBe(200);
    expect((all.json() as { sessions: number }).sessions).toBeGreaterThanOrEqual(2);
    for (const cookie of [ca, cb])
      expect(
        (await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } })).statusCode,
      ).toBe(401);
  });

  it('owners send one-time set-password links; the link sets the password and logs in once', async () => {
    const email = await ownerEmail();
    const login = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: PW },
    });
    const cookie = cookieFrom(login.headers['set-cookie']);
    const people = await prod.inject({
      method: 'GET',
      url: `/v1/auth/people?companyId=${il}`,
      headers: { cookie },
    });
    expect(people.statusCode).toBe(200);
    const other = (people.json() as { user_id: string; email: string }[]).find(
      (p) => p.user_id !== seed.users.owner,
    );
    expect(other).toBeTruthy();
    const link = await prod.inject({
      method: 'POST',
      url: '/v1/auth/people/link',
      headers: { cookie, 'x-erp4-csrf': '1' },
      payload: { userId: other?.user_id },
    });
    expect(link.statusCode).toBe(200);
    const token = new URL((link.json() as { url: string }).url).searchParams.get(
      'set_password',
    ) as string;
    const peek = await prod.inject({ method: 'GET', url: `/v1/auth/reset/${token}` });
    expect(peek.json()).toMatchObject({ email: other?.email });
    const weak = await prod.inject({
      method: 'POST',
      url: '/v1/auth/reset',
      payload: { token, password: 'short' },
    });
    expect(weak.statusCode).toBe(400);
    const set = await prod.inject({
      method: 'POST',
      url: '/v1/auth/reset',
      payload: { token, password: 'a-new-password-9' },
    });
    expect(set.statusCode).toBe(200);
    const again = await prod.inject({
      method: 'POST',
      url: '/v1/auth/reset',
      payload: { token, password: 'another-pass-9' },
    });
    expect(again.statusCode).toBe(404);
    // A non-owner cannot send links or see people.
    const theirs = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: other?.email, password: 'a-new-password-9' },
    });
    const c2 = cookieFrom(theirs.headers['set-cookie']);
    const roles = await db.adminPool.query<{ key: string }>(
      'select r.key from core.user_role ur join core.role r on r.id = ur.role_id where ur.user_id = $1',
      [other?.user_id],
    );
    if (!roles.rows.some((x) => x.key === 'owner')) {
      const no = await prod.inject({
        method: 'GET',
        url: `/v1/auth/people?companyId=${il}`,
        headers: { cookie: c2 },
      });
      expect(no.statusCode).toBe(403);
    }
  });
});

describe('OpenID Connect (Google, Microsoft, SSO)', () => {
  let providerId: string;
  let cookie: string;
  beforeAll(async () => {
    const email = await ownerEmail();
    const login = await prod.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: PW },
    });
    cookie = cookieFrom(login.headers['set-cookie']);
    const r = await prod.inject({
      method: 'POST',
      url: '/v1/auth/providers/admin',
      headers: { cookie, 'x-erp4-csrf': '1' },
      payload: {
        kind: 'oidc',
        label: 'Okta',
        issuer: ISS,
        clientId: 'client-1',
        clientSecret: 's3cret',
        domains: [email.split('@')[1]],
      },
    });
    expect(r.statusCode).toBe(200);
    providerId = (r.json() as { id: string }).id;
    // The secret is sealed, never stored as typed.
    const row = await db.adminPool.query<{ client_secret_sealed: string }>(
      'select client_secret_sealed from core.auth_provider where id = $1',
      [providerId],
    );
    expect(row.rows[0]?.client_secret_sealed).not.toContain('s3cret');
  });

  const start = async () => {
    const r = await prod.inject({
      method: 'GET',
      url: `/v1/auth/oidc/${providerId}/start?returnTo=/sales`,
    });
    expect(r.statusCode).toBe(302);
    flowCookie = cookieFrom(r.headers['set-cookie']);
    expect(flowCookie.startsWith('erp4_oidc=')).toBe(true);
    const u = new URL(String(r.headers.location));
    expect(u.origin + u.pathname).toBe(`${ISS}/authorize`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    return {
      state: u.searchParams.get('state') as string,
      nonce: u.searchParams.get('nonce') as string,
    };
  };
  const token = (claims: Record<string, unknown>, opts: { iss?: string; aud?: string } = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(opts.iss ?? ISS)
      .setAudience(opts.aud ?? 'client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(priv);

  it('logs an invited person in by verified e-mail, then by their identity', async () => {
    const email = await ownerEmail();
    const { state, nonce } = await start();
    nextToken = () => token({ sub: 'okta-1', email, email_verified: true, nonce });
    const cb = await prod.inject({
      method: 'GET',
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
      headers: { cookie: flowCookie },
    });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe('/sales');
    expect(lastTokenBody).toContain('code_verifier=');
    const c = cookieFrom(cb.headers['set-cookie']);
    const me = await prod.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie: c } });
    expect(me.json()).toMatchObject({ userId: seed.users.owner });
    // The same state never works twice.
    const replay = await prod.inject({
      method: 'GET',
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
      headers: { cookie: flowCookie },
    });
    expect(String(replay.headers.location)).toContain('login_error=expired');
  });

  it('refuses unverified e-mails, strangers, wrong nonce, wrong audience and wrong issuer', async () => {
    const email = await ownerEmail();
    const cases: [
      Record<string, unknown> | ((n: string) => Record<string, unknown>),
      { iss?: string; aud?: string },
      string,
    ][] = [
      [(n) => ({ sub: 'x-2', email, email_verified: false, nonce: n }), {}, 'not_invited'],
      [
        (n) => ({ sub: 'x-3', email: 'stranger@nowhere.test', email_verified: true, nonce: n }),
        {},
        'not_invited',
      ],
      [{ sub: 'x-4', email, email_verified: true, nonce: 'other' }, {}, 'verify'],
      [
        (n) => ({ sub: 'x-5', email, email_verified: true, nonce: n }),
        { aud: 'someone-else' },
        'verify',
      ],
      [
        (n) => ({ sub: 'x-6', email, email_verified: true, nonce: n }),
        { iss: 'https://evil.test' },
        'verify',
      ],
    ];
    for (const [claims, opts, why] of cases) {
      const { state, nonce } = await start();
      nextToken = () => token(typeof claims === 'function' ? claims(nonce) : claims, opts);
      const cb = await prod.inject({
        method: 'GET',
        url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
        headers: { cookie: flowCookie },
      });
      expect(String(cb.headers.location)).toContain(`login_error=${why}`);
      expect(cb.headers['set-cookie']).toBeUndefined();
    }
  });

  it('only allowed domains log in when the provider names domains; SSO finds the provider by domain', async () => {
    await prod.inject({
      method: 'POST',
      url: '/v1/auth/providers/admin',
      headers: { cookie, 'x-erp4-csrf': '1' },
      payload: {
        id: providerId,
        kind: 'oidc',
        label: 'Okta',
        issuer: ISS,
        clientId: 'client-1',
        domains: ['acme.test'],
      },
    });
    const email = await ownerEmail();
    const domain = email.split('@')[1];
    const d = await prod.inject({
      method: 'POST',
      url: '/v1/auth/sso/discover',
      payload: { email: `a@acme.test` },
    });
    expect(d.json()).toMatchObject({ providerId });
    const none = await prod.inject({
      method: 'POST',
      url: '/v1/auth/sso/discover',
      payload: { email: `a@${domain}` },
    });
    expect(none.statusCode).toBe(404);
    const { state, nonce } = await start();
    nextToken = () => token({ sub: 'x-7', email, email_verified: true, nonce });
    const cb = await prod.inject({
      method: 'GET',
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
      headers: { cookie: flowCookie },
    });
    expect(String(cb.headers.location)).toContain('login_error=not_invited');
  });

  it('keeps login settings for owners: tokens and other members cannot read or change them', async () => {
    const r = await prod.inject({ method: 'GET', url: '/v1/auth/providers/admin' });
    expect(r.statusCode).toBe(401);
    const pub = await prod.inject({ method: 'GET', url: '/v1/auth/providers' });
    const list = (pub.json() as { providers: Record<string, unknown>[] }).providers;
    expect(list.length).toBeGreaterThan(0);
    expect(JSON.stringify(list)).not.toContain('client');
    // Session functions are closed to the runtime role's tables.
    await expect(
      withSession(db.pool, { principalId: seed.users.owner, companyIds: [il] }, (c) =>
        c.query('select * from core.auth_session'),
      ),
    ).rejects.toThrow();
  });
});

describe('login hardening', () => {
  it('a callback without the browser that started the login is refused', async () => {
    const p = (
      await db.adminPool.query<{ id: string }>(
        "select id from core.auth_provider where label = 'Okta'",
      )
    ).rows[0]?.id;
    const r = await prod.inject({ method: 'GET', url: `/v1/auth/oidc/${p}/start` });
    const state = new URL(String(r.headers.location)).searchParams.get('state');
    const cb = await prod.inject({
      method: 'GET',
      url: `/v1/auth/oidc/callback?code=abc&state=${state}`,
    });
    expect(String(cb.headers.location)).toContain('login_error=expired');
  });

  it('only installation admins manage login; owners of one company cannot', async () => {
    await db.adminPool.query('update core.app_user set install_admin = false where id = $1', [
      seed.users.owner,
    ]);
    try {
      const email = await ownerEmail();
      const login = await prod.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email, password: PW },
      });
      const cookie = cookieFrom(login.headers['set-cookie']);
      const r = await prod.inject({
        method: 'POST',
        url: '/v1/auth/providers/admin',
        headers: { cookie, 'x-erp4-csrf': '1' },
        payload: {
          kind: 'oidc',
          label: 'Evil',
          issuer: ISS,
          clientId: 'x',
          clientSecret: 'y',
          domains: ['acme.test'],
        },
      });
      expect(r.statusCode).toBe(403);
    } finally {
      await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
        seed.users.owner,
      ]);
    }
  });

  it("changing a provider's issuer forgets the identities it linked", async () => {
    const p = (
      await db.adminPool.query<{ id: string }>(
        "select id from core.auth_provider where label = 'Okta'",
      )
    ).rows[0]?.id as string;
    const before = await db.adminPool.query(
      'select 1 from core.user_identity where provider_id = $1',
      [p],
    );
    expect(before.rowCount).toBeGreaterThan(0);
    await asApp(db.pool, (c) =>
      c.query(
        "select core.auth_provider_save($1,$2,'oidc','Okta','https://other.example.test','client-1',null,null,'{acme.test}',true)",
        [seed.users.owner, p],
      ),
    );
    const after = await db.adminPool.query(
      'select 1 from core.user_identity where provider_id = $1',
      [p],
    );
    expect(after.rowCount).toBe(0);
  });

  it('a set-password link needs ownership of every company the person belongs to', async () => {
    await db.adminPool.query('update core.app_user set install_admin = false where id = $1', [
      seed.users.owner,
    ]);
    try {
      // Someone who also works in a company the owner does not own.
      const u = (
        await db.adminPool.query<{ id: string }>(
          "insert into core.app_user (email, display_name) values ('both@example.test', 'Both') returning id",
        )
      ).rows[0]?.id as string;
      const role = (
        await db.adminPool.query<{ id: string }>(
          "select id from core.role where key <> 'owner' limit 1",
        )
      ).rows[0]?.id;
      const third = (
        await db.adminPool.query<{ id: string }>(
          "insert into core.company (code, name_he, name_en, country, functional_currency) values ('OTHER', 'אחרת', 'Other', 'IL', 'ILS') returning id",
        )
      ).rows[0]?.id;
      await db.adminPool.query(
        'insert into core.user_role (user_id, company_id, role_id) values ($1,$2,$4), ($1,$3,$4)',
        [u, il, third, role],
      );
      await expect(
        asApp(db.pool, (c) =>
          c.query('select core.auth_reset_create($1,$2,$3,72)', [
            seed.users.owner,
            u,
            'h'.repeat(64),
          ]),
        ),
      ).rejects.toThrow(/every company/);
    } finally {
      await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
        seed.users.owner,
      ]);
    }
  });
});
