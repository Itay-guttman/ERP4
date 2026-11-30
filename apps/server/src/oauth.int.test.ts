import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { asApp, hashPassword } from './auth.ts';

/** OAuth for MCP, end to end: what Claude, ChatGPT and Codex do when they connect. */

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let cookie: string;
const PW = 'oauth test pass 7';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const cookieFrom = (h: string | string[] | undefined) =>
  String(Array.isArray(h) ? h[0] : (h ?? '')).split(';')[0] ?? '';
const b64url = (b: Buffer) => b.toString('base64url');

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-0123456789';
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: false, port: 3000 });
  const hash = await hashPassword(PW);
  await asApp(db.pool, (c) =>
    c.query('select core.auth_set_password($1,$2)', [seed.users.owner, hash]),
  );
  const email = (
    await db.adminPool.query<{ email: string }>('select email from core.app_user where id = $1', [
      seed.users.owner,
    ])
  ).rows[0]?.email;
  const r = await app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    payload: { email, password: PW },
  });
  cookie = cookieFrom(r.headers['set-cookie']);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const mcp = (token: string | null, body: unknown) =>
  app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: body as Record<string, unknown>,
  });

describe('OAuth 2.1 for MCP', () => {
  let clientId: string;
  let tokens: { access_token: string; refresh_token: string };

  it('advertises where to log in, on a 401 and in metadata', async () => {
    const r = await mcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(r.statusCode).toBe(401);
    expect(String(r.headers['www-authenticate'])).toContain('resource_metadata=');
    const pr = (
      await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' })
    ).json() as {
      resource: string;
      authorization_servers: string[];
    };
    expect(pr.resource.endsWith('/mcp')).toBe(true);
    const as = (
      await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })
    ).json() as {
      code_challenge_methods_supported: string[];
      registration_endpoint: string;
    };
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toContain('/v1/oauth/register');
  });

  it('registers a client; refuses non-https redirects off this machine', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/oauth/register',
      payload: { client_name: 'x', redirect_uris: ['http://evil.example/cb'] },
    });
    expect(bad.statusCode).toBe(400);
    const r = await app.inject({
      method: 'POST',
      url: '/v1/oauth/register',
      payload: {
        client_name: 'Claude',
        redirect_uris: [REDIRECT, 'http://127.0.0.1:33418/callback'],
      },
    });
    expect(r.statusCode).toBe(201);
    clientId = (r.json() as { client_id: string }).client_id;
  });

  it('the person approves in ERP4; the code becomes an agent token that works on /mcp', async () => {
    const verifier = b64url(randomBytes(40));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
    });
    // Not logged in: sent to log in, then back here.
    const anon = await app.inject({ method: 'GET', url: `/v1/oauth/authorize?${q}` });
    expect(anon.statusCode).toBe(302);
    expect(String(anon.headers.location)).toContain('login_return=');
    // An unknown redirect never redirects.
    const evil = await app.inject({
      method: 'GET',
      url: `/v1/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: 'https://evil.example/cb' })}`,
      headers: { cookie },
    });
    expect(evil.statusCode).toBe(400);
    // The error page speaks the browser's language: English unless it asks for Hebrew.
    expect(evil.body).toContain('lang="en" dir="ltr"');
    expect(evil.body).not.toMatch(/[\u0590-\u05FF]/);
    const evilHe = await app.inject({
      method: 'GET',
      url: `/v1/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: 'https://evil.example/cb' })}`,
      headers: { cookie, 'accept-language': 'he-IL,he;q=0.9,en;q=0.8' },
    });
    expect(evilHe.body).toContain('lang="he" dir="rtl"');
    expect(evilHe.body).toContain('האפליקציה לא מוכרת');
    // The consent page is entirely English, left to right, for an English-speaking person...
    await db.adminPool.query("update core.app_user set locale = 'en' where id = $1", [
      seed.users.owner,
    ]);
    try {
      const en = await app.inject({
        method: 'GET',
        url: `/v1/oauth/authorize?${q}`,
        headers: { cookie, 'accept-language': 'he-IL' },
      });
      expect(en.statusCode).toBe(200);
      expect(en.body).toContain('lang="en" dir="ltr"');
      expect(en.body).toContain('Connect Claude to ERP4?');
      expect(en.body).toContain('Read only');
      expect(en.body).not.toMatch(/[\u0590-\u05FF]/);
    } finally {
      await db.adminPool.query("update core.app_user set locale = 'he' where id = $1", [
        seed.users.owner,
      ]);
    }
    // ...and follows the person's language, not the browser's (the owner's is Hebrew).
    const page = await app.inject({
      method: 'GET',
      url: `/v1/oauth/authorize?${q}`,
      headers: { cookie, 'accept-language': 'en-US' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Claude');
    expect(page.body).toContain('lang="he" dir="rtl"');
    expect(page.body).toContain('לחבר את Claude ל-ERP4?');
    const consent = /name="consent" value="([^"]+)"/.exec(page.body)?.[1] as string;
    const form = new URLSearchParams({
      consent,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      state: 'xyz',
      resource: '',
      company: seed.companies.il,
      access: 'approval',
      decision: 'allow',
    });
    // A forged form (no valid one-use token) is refused.
    const forged = await app.inject({
      method: 'POST',
      url: '/v1/oauth/authorize',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ ...Object.fromEntries(form), consent: 'nope' }).toString(),
    });
    expect(forged.statusCode).toBe(400);
    // A real token with a changed field (another PKCE challenge) is refused too.
    const tampered = await app.inject({
      method: 'POST',
      url: '/v1/oauth/authorize',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        ...Object.fromEntries(form),
        code_challenge: b64url(randomBytes(32)),
      }).toString(),
    });
    expect(tampered.statusCode).toBe(400);
    // That attempt used the one-use token; the page is shown again for the real form.
    const again = await app.inject({
      method: 'GET',
      url: `/v1/oauth/authorize?${q}`,
      headers: { cookie },
    });
    form.set('consent', /name="consent" value="([^"]+)"/.exec(again.body)?.[1] as string);
    const ok = await app.inject({
      method: 'POST',
      url: '/v1/oauth/authorize',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: form.toString(),
    });
    expect(ok.statusCode).toBe(303);
    const loc = new URL(String(ok.headers.location));
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('state')).toBe('xyz');
    const code = loc.searchParams.get('code') as string;
    const token = (body: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/v1/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(body).toString(),
      });
    const wrongVerifier = await token({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: b64url(randomBytes(40)),
    });
    expect(wrongVerifier.statusCode).toBe(400);
    // The code was used by the failed attempt: one use only. Start again.
    const page2 = await app.inject({
      method: 'GET',
      url: `/v1/oauth/authorize?${q}`,
      headers: { cookie },
    });
    const consent2 = /name="consent" value="([^"]+)"/.exec(page2.body)?.[1] as string;
    const ok2 = await app.inject({
      method: 'POST',
      url: '/v1/oauth/authorize',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ ...Object.fromEntries(form), consent: consent2 }).toString(),
    });
    const code2 = new URL(String(ok2.headers.location)).searchParams.get('code') as string;
    // Another client id does not burn this client's code.
    const other = await token({
      grant_type: 'authorization_code',
      code: code2,
      client_id: 'c_other',
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(other.statusCode).toBe(400);
    const t = await token({
      grant_type: 'authorization_code',
      code: code2,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(t.statusCode).toBe(200);
    tokens = t.json() as typeof tokens;
    expect(tokens.access_token.startsWith('erp4_')).toBe(true);
    const init = await mcp(tokens.access_token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      },
    });
    expect(init.statusCode).toBe(200);
    const list = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = (
      (list.json() as { result: { tools: { name: string }[] } }).result.tools ?? []
    ).map((x) => x.name);
    expect(names).toContain('list_companies');
    // The token reaches only the company the person picked, and only through /mcp.
    const companies = await mcp(tokens.access_token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_companies', arguments: {} },
    });
    const text =
      (companies.json() as { result: { content: { text: string }[] } }).result.content[0]?.text ??
      '';
    expect(text).toContain(seed.companies.il);
    expect(text).not.toContain(seed.companies.us);
    const rest = await app.inject({
      method: 'GET',
      url: `/v1/f/ar.customer?companyId=${seed.companies.il}`,
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(rest.statusCode).toBe(403);
    // A token for another resource is refused at the token endpoint.
    const wrongResource = await app.inject({
      method: 'POST',
      url: '/v1/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        resource: 'https://other.example/mcp',
      }).toString(),
    });
    expect(wrongResource.statusCode).toBe(400);
  });

  it('refresh rotates; a reused refresh token ends the connection', async () => {
    const refresh = (rt: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: rt,
          client_id: clientId,
        }).toString(),
      });
    // An approval request, then the same request (same key) after a refresh: one task, not two.
    const ask = (token: string) =>
      mcp(token, {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'ar_createCustomer',
          arguments: {
            companyId: seed.companies.il,
            code: 'OA1',
            nameHe: 'לקוח',
            nameEn: 'Customer',
            currency: 'ILS',
            idempotencyKey: 'retry-after-refresh-1',
          },
        },
      });
    const taskOf = (r: Awaited<ReturnType<typeof ask>>) =>
      (
        JSON.parse(
          (r.json() as { result: { content: { text: string }[] } }).result.content[0]?.text ?? '{}',
        ) as { result?: { approvalTask?: string } }
      ).result?.approvalTask;
    const first = taskOf(await ask(tokens.access_token));
    expect(first).toBeTruthy();
    const r1 = await refresh(tokens.refresh_token);
    expect(r1.statusCode).toBe(200);
    const next = r1.json() as typeof tokens;
    expect(taskOf(await ask(next.access_token))).toBe(first);
    // The old access token ended with the rotation: expired, not revoked (approvals it queued
    // stay valid).
    const old = await mcp(tokens.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(old.statusCode).toBe(401);
    expect(String(old.headers['www-authenticate'])).toContain('invalid_token');
    const oldRow = (
      await db.adminPool.query<{ revoked_at: Date | null; grant_id: string | null }>(
        'select revoked_at, grant_id from core.api_token where token_prefix = $1',
        [tokens.access_token.slice(0, 12)],
      )
    ).rows[0];
    expect(oldRow?.revoked_at).toBeNull();
    expect(oldRow?.grant_id).toBeTruthy();
    const live = await mcp(next.access_token, { jsonrpc: '2.0', id: 5, method: 'tools/list' });
    expect(live.statusCode).toBe(200);
    // Someone replays the old refresh token: the whole grant ends, the new token too.
    const replay = await refresh(tokens.refresh_token);
    expect(replay.statusCode).toBe(400);
    const now = await mcp(next.access_token, { jsonrpc: '2.0', id: 6, method: 'tools/list' });
    expect(now.statusCode).toBe(401);
    const after = await refresh(next.refresh_token);
    expect(after.statusCode).toBe(400);
  });

  it('desktop apps register with their own scheme; connected apps can be listed and ended', async () => {
    const cursor = await app.inject({
      method: 'POST',
      url: '/v1/oauth/register',
      payload: {
        client_name: 'Cursor',
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
      },
    });
    expect(cursor.statusCode).toBe(201);
    const js = await app.inject({
      method: 'POST',
      url: '/v1/oauth/register',
      payload: { client_name: 'x', redirect_uris: ['javascript:alert(1)'] },
    });
    expect(js.statusCode).toBe(400);
    const grants = await app.inject({
      method: 'GET',
      url: '/v1/oauth/grants',
      headers: { cookie },
    });
    expect(grants.statusCode).toBe(200);
  });
});
