import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from 'jose';
import { open, seal, withSession } from '@erp4/kernel';
import { setupBooks } from './db/provision.ts';
import type { Actor, Deps } from './api-surface.ts';
import { guardedFetch } from './integrations.ts';

/**
 * Login. Four ways in, one rule: only people who are already users (invited by an owner) get in.
 * - E-mail and password (scrypt; 5 failures per e-mail or 20 per address in 15 minutes lock out).
 * - Google, Microsoft and any OpenID Connect SSO (authorization code + PKCE, state and nonce,
 *   the ID token verified against the provider's keys, issuer and audience).
 * Sessions live on the server; the browser holds an HttpOnly, SameSite=Lax cookie. Requests that
 * change data with the cookie must carry the X-ERP4-CSRF header (cross-site pages cannot send it).
 */

const scrypt = promisify(scryptCb) as (
  pw: string,
  salt: Buffer,
  len: number,
  opts: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;
const N = 2 ** 15;
const SESSION_HOURS = 12;
export const COOKIE = 'erp4_session';

/**
 * scrypt takes about 32 MB and real CPU: at most 4 run at once, and at most 32 wait. Beyond that
 * login answers "busy" (429) instead of letting a burst of requests exhaust the server.
 */
let running = 0;
const waiting: (() => void)[] = [];
export class AuthBusy extends Error {}
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= 4) {
    if (waiting.length >= 32) throw new AuthBusy('busy');
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await limited(() =>
    scrypt(pw, salt, 64, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }),
  );
  return `scrypt$${N}$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, salt, key] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64');
  const got = await limited(() =>
    scrypt(pw, Buffer.from(salt, 'base64'), want.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    }),
  );
  return got.length === want.length && timingSafeEqual(got, want);
}
// Compared against when the e-mail is unknown, so timing does not reveal who has an account.
const DUMMY = `scrypt$${N}$8$1$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;

export const passwordRule = z
  .string()
  .min(10, 'at least 10 characters')
  .max(200)
  .refine((p) => /[A-Za-z֐-׿]/.test(p) && /\d/.test(p), 'letters and digits');

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64url = (b: Buffer) => b.toString('base64url');

/** Runs a function as erp4_app (no principal): only the auth functions are open to it. */
export async function asApp<T>(runtime: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await runtime.connect();
  try {
    await c.query('begin');
    await c.query('set local role erp4_app');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

const FLOW_COOKIE = 'erp4_oidc';
const cookieOf = (req: FastifyRequest, name = COOKIE): string | null => {
  const raw = String(req.headers.cookie ?? '');
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
};
const publicUrl = () =>
  (process.env['ERP4_PUBLIC_URL'] ?? 'http://localhost:5173').replace(/\/$/, '');
const secure = () => publicUrl().startsWith('https://');
const setCookie = (reply: FastifyReply, token: string, maxAge: number) =>
  reply.header(
    'set-cookie',
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure() ? '; Secure' : ''}`,
  );
/** Only paths on this site (no open redirects). */
const safeReturn = (p: unknown) =>
  typeof p === 'string' &&
  /^\/(?![/\\])[^\s]*$/.test(p) &&
  (!/^\/(v1|mcp)(\/|$)/i.test(p) || /^\/v1\/oauth\/authorize\?/.test(p)) &&
  p.length <= (/^\/v1\/oauth\/authorize\?/.test(p) ? 4000 : 500)
    ? p
    : '/';

/**
 * The person behind the session cookie (null: no cookie; 'invalid': a cookie that is not a
 * session). State-changing requests with a cookie need the CSRF header and a same-site Origin.
 */
/**
 * The address limits count by: an IPv4 address, or an IPv6 /64 (one home or server gets a whole
 * /64, so counting single IPv6 addresses would let one machine look like millions).
 */
export function addressKey(ip: string): string {
  const v = ip.replace(/^::ffff:/i, '');
  if (!v.includes(':')) return v;
  const [head = '', tail = ''] = v.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = v.includes('::')
    ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
    : h;
  return `${full
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** A write that came from ERP4's own pages (the same checks as every cookie write). */
export const fromOwnPage = (req: FastifyRequest): boolean => {
  if (req.headers['x-erp4-csrf'] !== '1') return false;
  const origin = req.headers.origin;
  return (
    !origin ||
    origin === new URL(publicUrl()).origin ||
    // The page's own address (same origin): the old host name still works after the public URL moves.
    origin === `http://${req.headers.host}` ||
    origin === `https://${req.headers.host}`
  );
};

export async function sessionActor(
  runtime: Pool,
  req: FastifyRequest,
): Promise<Actor | null | 'invalid' | 'csrf'> {
  const token = cookieOf(req);
  if (!token) return null;
  if (!/^[A-Za-z0-9_-]{40,80}$/.test(token)) return 'invalid';
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !fromOwnPage(req)) return 'csrf';
  // Only requests the person made keep the session alive (the app marks them); polling does not.
  const touch = req.headers['x-erp4-active'] === '1';
  const r = await asApp(runtime, (c) =>
    c.query<{ user_id: string; company_ids: string[] }>(
      'select * from core.auth_session_resolve($1,$2)',
      [sha(token), touch],
    ),
  );
  const s = r.rows[0];
  return s ? { userId: s.user_id, companyIds: s.company_ids } : 'invalid';
}

/**
 * The browser session behind the cookie, with no CSRF check: only for flows that carry their own
 * one-use form token bound to this session (the OAuth approval page).
 */
export async function browserSession(
  runtime: Pool,
  req: FastifyRequest,
): Promise<{ userId: string; companyIds: string[]; sessionHash: string } | null> {
  const token = cookieOf(req);
  if (!token || !/^[A-Za-z0-9_-]{40,80}$/.test(token)) return null;
  const r = await asApp(runtime, (c) =>
    c.query<{ user_id: string; company_ids: string[] }>(
      'select * from core.auth_session_resolve($1,true)',
      [sha(token)],
    ),
  );
  const s = r.rows[0];
  return s ? { userId: s.user_id, companyIds: s.company_ids, sessionHash: sha(token) } : null;
}

async function startSession(
  runtime: Pool,
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
  method: 'password' | 'google' | 'microsoft' | 'oidc',
) {
  const token = b64url(randomBytes(32));
  await asApp(runtime, (c) =>
    c.query('select core.auth_session_create($1,$2,$3,$4,$5,$6)', [
      sha(token),
      userId,
      method,
      req.ip,
      String(req.headers['user-agent'] ?? ''),
      SESSION_HOURS,
    ]),
  );
  setCookie(reply, token, SESSION_HOURS * 3600);
}

// ---- OpenID Connect ----
interface Provider {
  id: string;
  kind: 'google' | 'microsoft' | 'oidc';
  label: string;
  issuer: string;
  client_id: string;
  client_secret_sealed: string;
  tenant: string | null;
  domains: string[];
}
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
type Fetcher = typeof guardedFetch;
let fetcher: Fetcher = guardedFetch;
/** Tests stand in for the identity provider. */
export const setAuthFetch = (f: Fetcher) => {
  fetcher = f;
};
const cache = new Map<string, { at: number; value: unknown }>();
async function getJson<T>(url: string): Promise<T> {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.value as T;
  const r = await fetcher(url, { method: 'GET', headers: { accept: 'application/json' } });
  if (r.status !== 200) throw new Error(`the identity provider answered ${r.status}`);
  const value = JSON.parse(await r.text()) as T;
  cache.set(url, { at: Date.now(), value });
  return value;
}

/** Where each kind of provider lives. */
export function issuerFor(kind: Provider['kind'], issuer: string, tenant: string | null): string {
  if (kind === 'google') return 'https://accounts.google.com';
  if (kind === 'microsoft')
    return `https://login.microsoftonline.com/${encodeURIComponent(tenant || 'organizations')}/v2.0`;
  return issuer.replace(/\/$/, '');
}

/** Anyone may open an account (a demo company of their own) when the installation allows it. */
export const openSignup = () => process.env['ERP4_OPEN_SIGNUP'] === '1';
const redirectUri = () => `${publicUrl()}/v1/auth/oidc/callback`;

/**
 * Checks an ID token and says who it is. Microsoft's multi-tenant issuer carries the tenant in
 * the token. Whether the e-mail can link to an invited user: Google and generic providers must
 * mark it verified; Microsoft only within a named directory (not common / organizations) or with
 * xms_edov (the domain is verified) — so nobody claims someone else's e-mail.
 */
export async function verifyIdToken(
  p: Provider,
  disc: Discovery,
  jwks: JSONWebKeySet,
  idToken: string,
  nonce: string,
): Promise<{
  subject: string;
  email: string | null;
  emailOk: boolean;
  name: string | null;
  picture?: string | null;
  locale?: string | null;
  workspace?: string | null;
}> {
  const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
    audience: p.client_id,
    clockTolerance: 60,
  });
  const claims = payload as JWTPayload & {
    nonce?: string;
    email?: string;
    email_verified?: boolean | string;
    preferred_username?: string;
    name?: string;
    picture?: string;
    locale?: string;
    tid?: string;
    oid?: string;
    hd?: string;
    xms_edov?: boolean;
  };
  const expected = disc.issuer.replace('{tenantid}', claims.tid ?? '');
  const googleBare = p.kind === 'google' && claims.iss === 'accounts.google.com';
  if (claims.iss !== expected && !googleBare)
    throw new Error('the token comes from another issuer');
  if (claims.nonce !== nonce) throw new Error('the token is not for this login');
  if (!claims.sub) throw new Error('the token names no one');
  const email = (
    claims.email ??
    (p.kind === 'microsoft' ? claims.preferred_username : undefined) ??
    ''
  )
    .trim()
    .toLowerCase();
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  const namedTenant =
    p.kind === 'microsoft' &&
    !['common', 'organizations', 'consumers', ''].includes((p.tenant ?? '').toLowerCase());
  const domain = email.split('@')[1] ?? '';
  let emailOk =
    Boolean(email) && (p.kind === 'microsoft' ? namedTenant || claims.xms_edov === true : verified);
  if (p.kind === 'google') {
    // A company address counts only when Google Workspace vouches for the domain (hd); a consumer
    // Google account on someone's work address does not.
    const consumer = ['gmail.com', 'googlemail.com'].includes(domain);
    if (!consumer && claims.hd !== domain) emailOk = false;
  }
  // A generic SSO links by e-mail only for the domains it is set up for.
  if (p.kind === 'oidc' && !p.domains.length) emailOk = false;
  if (p.domains.length && !p.domains.includes(domain)) emailOk = false;
  // Microsoft: one identity per person in a directory (tid + oid), as Microsoft advises.
  const subject =
    p.kind === 'microsoft' && claims.tid && claims.oid ? `${claims.tid}:${claims.oid}` : claims.sub;
  return {
    subject,
    email: email || null,
    emailOk,
    name: typeof claims.name === 'string' ? claims.name.slice(0, 120) : null,
    picture:
      typeof claims.picture === 'string' && /^https:\/\//.test(claims.picture)
        ? claims.picture.slice(0, 500)
        : null,
    locale: typeof claims.locale === 'string' ? claims.locale.slice(0, 20) : null,
    // A Google Workspace domain the provider vouches for: the person's company.
    workspace:
      p.kind === 'google' && typeof claims.hd === 'string' ? claims.hd.slice(0, 200) : null,
  };
}

/** Where a new person came from: UTM tags and referrer the app saved in a cookie (erp4_src). */
function sourceOf(req: FastifyRequest): Record<string, string> {
  try {
    const raw = cookieOf(req, 'erp4_src');
    const j = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const out: Record<string, string> = {};
    for (const k of [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'utm_term',
      'ref',
      'referrer',
      'landing',
    ])
      if (typeof j[k] === 'string' && j[k]) out[k] = (j[k] as string).slice(0, 300);
    return out;
  } catch {
    return {};
  }
}

/** Text a visitor chose (name, UTM tags, browser), shortened and with links defused for e-mail. */
const tame = (v: string | null | undefined, max = 80) =>
  (v ?? '')
    .slice(0, max)
    .replace(/:\/\//g, ' : / / ')
    .replace(/\bwww\./gi, 'www .');

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * A new person signed up: kept for the installation admin (Settings → Login & people → Sign-ups)
 * and, when ERP4_SIGNUP_NOTIFY and a mail key are set, sent to that address. Never blocks the login.
 */
async function signupNotice(
  runtime: Pool,
  userId: string,
  who: Awaited<ReturnType<typeof verifyIdToken>>,
  provider: string,
  req: FastifyRequest,
): Promise<void> {
  const edition = process.env['ERP4_EDITION'] || 'erp';
  const source = sourceOf(req);
  const agent = String(req.headers['user-agent'] ?? '').slice(0, 400);
  try {
    await asApp(runtime, (c) =>
      c.query('select core.signup_log_put($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [
        userId,
        who.email,
        who.name,
        who.picture ?? null,
        who.workspace ?? null,
        who.locale ?? null,
        provider,
        edition,
        JSON.stringify(source),
        req.ip,
        agent,
      ]),
    );
  } catch {
    // The record is a convenience: the account works without it.
  }
  void signupMail(who, provider, edition, source, req.ip, agent).catch(() => undefined);
}

/**
 * The sign-up e-mail to ERP4_SIGNUP_NOTIFY through Resend. Resolves to what happened, so the admin's
 * test button can say whether the setup works.
 */
async function signupMail(
  who: Pick<Awaited<ReturnType<typeof verifyIdToken>>, 'email' | 'name' | 'workspace' | 'locale'>,
  provider: string,
  edition: string,
  source: Record<string, string>,
  ip: string,
  agent: string,
  test = false,
): Promise<{ sent: boolean; reason?: string }> {
  const to = process.env['ERP4_SIGNUP_NOTIFY'];
  const key = process.env['ERP4_RESEND_API_KEY'];
  if (!to) return { sent: false, reason: 'ERP4_SIGNUP_NOTIFY is not set' };
  if (!key) return { sent: false, reason: 'ERP4_RESEND_API_KEY is not set' };
  const product =
    edition === 'erp' ? 'ERP4' : `ERP4 ${edition[0]?.toUpperCase()}${edition.slice(1)}`;
  const rows: [string, string][] = [
    ['Name', tame(who.name)],
    ['E-mail', who.email ?? ''],
    ['Company domain (Google Workspace)', who.workspace ?? 'personal Google account'],
    ['Product', product],
    ['Signed in with', provider],
    ['Language', who.locale ?? ''],
    ...Object.entries(source).map(([k, v]) => [k, tame(v)] as [string, string]),
    ['IP', ip],
    ['Browser', tame(agent, 120)],
    ['Time (UTC)', new Date().toISOString().replace('T', ' ').slice(0, 19)],
  ];
  const html = `${test ? '<p><i>Test e-mail: this is what a sign-up notice looks like.</i></p>' : ''}<p><b>${esc(tame(who.name) || who.email)}</b> just opened an account on ${esc(product)}.</p>
<table cellpadding="4" style="border-collapse:collapse;font:14px sans-serif">${rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="color:#666">${esc(k)}</td><td>${esc(v)}</td></tr>`)
    .join('')}</table>
<p><a href="${esc(publicUrl())}">Open ${esc(product)}</a>: Settings → Login &amp; people → Sign-ups.</p>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: process.env['ERP4_MAIL_FROM'] ?? `${product} <onboarding@resend.dev>`,
      to: to
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      subject: `${test ? '[Test] ' : ''}New sign-up on ${product}: ${tame(who.name, 60) || who.email}${who.workspace ? ` (${who.workspace})` : ''}`,
      html,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return { sent: true };
  let reason = `mail service answered ${res.status}`;
  try {
    const j = (await res.json()) as { message?: unknown };
    if (typeof j.message === 'string') reason += `: ${j.message.slice(0, 200)}`;
  } catch {
    // keep the status alone
  }
  return { sent: false, reason };
}

export function registerAuth(
  deps: Deps,
  opts: { devAuth: boolean; license?: { assertWritable: (feature: string) => void } },
): void {
  const { app, runtime } = deps;
  const noteSignup = (
    userId: string,
    who: Awaited<ReturnType<typeof verifyIdToken>>,
    provider: string,
    req: FastifyRequest,
  ) => signupNotice(runtime, userId, who, provider, req);
  const tooMany = (reply: FastifyReply) =>
    reply
      .code(429)
      .send({ error: 'locked', message: 'too many attempts; try again in 15 minutes' });

  // Which buttons the login page shows.
  // Which product this server is (ERP4, or one of its editions), for the login page and menu.
  app.get('/v1/edition', async () => {
    const key = process.env['ERP4_EDITION'] ?? 'erp';
    return {
      key: ['erp', 'payables', 'procure', 'expenses'].includes(key) ? key : 'erp',
      name: process.env['ERP4_BRAND_NAME']?.slice(0, 40) || null,
    };
  });

  app.get('/v1/auth/providers', async () => {
    const r = await asApp(runtime, (c) =>
      c.query<{ id: string; kind: string; label: string; sso: boolean }>(
        'select * from core.auth_providers_public()',
      ),
    );
    return { providers: r.rows, devAuth: opts.devAuth, signup: openSignup() };
  });

  // A person's own new company (owned by them, with its books). People only: an API token or an
  // AI agent never creates companies.
  app.post('/v1/auth/companies', async (req, reply) => {
    const s = await sessionActor(runtime, req);
    if (s === 'csrf')
      return reply.code(403).send({ error: 'forbidden', message: 'missing CSRF header' });
    if (!s || s === 'invalid') return reply.code(401).send({ error: 'unauthenticated' });
    const x = z
      .object({
        name: z.string().trim().min(1).max(120),
        country: z.string().regex(/^[A-Z]{2}$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        vat: z.string().trim().max(40).optional(),
      })
      .parse(req.body);
    let id: string;
    try {
      id = await withSession(
        runtime,
        { principalId: s.userId, companyIds: s.companyIds },
        async (c) =>
          (
            await c.query<{ id: string }>('select core.company_create_self($1,$2,$3,$4,$5) as id', [
              s.userId,
              x.name,
              x.country,
              x.currency,
              x.vat ?? null,
            ])
          ).rows[0]?.id as string,
      );
    } catch (err) {
      const m = String((err as Error).message ?? '');
      if (m.startsWith('company:')) return reply.code(422).send({ error: 'invalid', message: m });
      throw err;
    }
    await withSession(runtime, { principalId: s.userId, companyIds: [id] }, (c) =>
      setupBooks(c, id, x.currency),
    );
    return { id };
  });

  app.post('/v1/auth/login', async (req, reply) => {
    const x = z
      .object({ email: z.email().max(200), password: z.string().min(1).max(200) })
      .parse(req.body);
    const email = x.email.trim().toLowerCase();
    const f = (
      await asApp(runtime, (c) =>
        c.query<{ by_email: number; by_ip: number; by_pair: number }>(
          'select * from core.auth_failures($1,$2)',
          [email, addressKey(req.ip)],
        ),
      )
    ).rows[0];
    // 5 wrong tries for an e-mail from one address, 20 from one address, 50 for one e-mail from
    // anywhere (so a stranger cannot lock the owner out from their own address).
    if (f && (f.by_pair >= 5 || f.by_ip >= 20)) return tooMany(reply);
    // Under attack from many addresses: only addresses this person logged in from lately get in.
    if (
      f &&
      f.by_email >= 50 &&
      !(
        await asApp(runtime, (c) =>
          c.query<{ ok: boolean }>('select core.auth_known_address($1,$2) as ok', [
            email,
            addressKey(req.ip),
          ]),
        )
      ).rows[0]?.ok
    )
      return tooMany(reply);
    const u = (
      await asApp(runtime, (c) =>
        c.query<{ user_id: string; password_hash: string | null; active: boolean }>(
          'select * from core.auth_password_lookup($1)',
          [email],
        ),
      )
    ).rows[0];
    const ok = await verifyPassword(x.password, u?.password_hash ?? DUMMY);
    await asApp(runtime, (c) =>
      c.query('select core.auth_attempt($1,$2,$3)', [
        email,
        addressKey(req.ip),
        ok && Boolean(u?.active),
      ]),
    );
    if (!ok || !u?.active || !u.password_hash)
      return reply
        .code(401)
        .send({ error: 'unauthenticated', message: 'wrong e-mail or password' });
    await startSession(runtime, req, reply, u.user_id, 'password');
    return { ok: true };
  });

  /** Log out on every device: all of this person's sessions end, this one too. */
  app.post('/v1/auth/logout-all', async (req, reply) => {
    if (!fromOwnPage(req)) return reply.code(403).send({ error: 'csrf' });
    const token = cookieOf(req);
    if (!token) return reply.code(401).send({ error: 'unauthenticated' });
    const n = (
      await asApp(runtime, (c) =>
        c.query<{ n: number }>('select core.auth_session_revoke_all($1) as n', [sha(token)]),
      )
    ).rows[0]?.n;
    setCookie(reply, '', 0);
    return { ok: true, sessions: n ?? 0 };
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    if (!fromOwnPage(req)) return reply.code(403).send({ error: 'csrf' });
    const token = cookieOf(req);
    if (token)
      await asApp(runtime, (c) => c.query('select core.auth_session_revoke($1)', [sha(token)]));
    setCookie(reply, '', 0);
    return { ok: true };
  });

  // Who is logged in (the web app's identity). With dev auth and no session: the demo owner.
  app.get('/v1/auth/me', async (req, reply) => {
    const s = await sessionActor(runtime, req);
    if (s && typeof s === 'object') {
      // The person's saved language: the app shows it when the browser has no choice of its own.
      const locale = (
        await withSession(runtime, { principalId: s.userId, companyIds: s.companyIds }, (c) =>
          c.query<{ locale: string }>('select locale from core.app_user where id = $1', [s.userId]),
        )
      ).rows[0]?.locale;
      // Companies come ordered by code: the first opens.
      return {
        userId: s.userId,
        companyIds: s.companyIds,
        companyId: s.companyIds[0] ?? null,
        locale: locale === 'he' || locale === 'en' ? locale : null,
        session: true,
      };
    }
    if (opts.devAuth) return reply.redirect('/v1/dev/identity');
    return reply.code(401).send({ error: 'unauthenticated' });
  });

  // SSO by e-mail: which provider owns this domain.
  app.post('/v1/auth/sso/discover', async (req, reply) => {
    const x = z.object({ email: z.email().max(200) }).parse(req.body);
    const domain = x.email.split('@')[1]?.toLowerCase() ?? '';
    const r = await asApp(runtime, (c) =>
      c.query<{ id: string | null }>('select core.auth_provider_for_domain($1) as id', [domain]),
    );
    const id = r.rows[0]?.id;
    if (!id)
      return reply.code(404).send({ error: 'no_sso', message: 'no SSO is set up for this domain' });
    return { providerId: id };
  });

  const loadProvider = async (id: string): Promise<Provider | undefined> =>
    (
      await asApp(runtime, (c) =>
        c.query<Provider>('select * from core.auth_provider_get($1)', [id]),
      )
    ).rows[0];
  const discover = (p: Provider) =>
    getJson<Discovery>(`${issuerFor(p.kind, p.issuer, p.tenant)}/.well-known/openid-configuration`);

  app.get<{ Params: { id: string } }>('/v1/auth/oidc/:id/start', async (req, reply) => {
    const id = z.uuid().parse(req.params.id);
    const p = await loadProvider(id);
    if (!p) return reply.code(404).send({ error: 'not_found' });
    const disc = await discover(p);
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    const nonce = b64url(randomBytes(16));
    const back = safeReturn((req.query as { returnTo?: string }).returnTo);
    // Bound to this browser: the callback must come back with the same cookie.
    const browser = b64url(randomBytes(24));
    await asApp(runtime, (c) =>
      c.query('select core.auth_flow_put($1,$2,$3,$4,$5,$6)', [
        state,
        p.id,
        verifier,
        nonce,
        back,
        sha(browser),
      ]),
    );
    reply.header(
      'set-cookie',
      `${FLOW_COOKIE}=${browser}; Path=/v1/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=600${secure() ? '; Secure' : ''}`,
    );
    const u = new URL(disc.authorization_endpoint);
    u.search = new URLSearchParams({
      response_type: 'code',
      client_id: p.client_id,
      redirect_uri: redirectUri(),
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return reply.redirect(u.toString());
  });

  app.get('/v1/auth/oidc/callback', async (req, reply) => {
    const fail = (why: string) => reply.redirect(`/?login_error=${encodeURIComponent(why)}`);
    const q = req.query as { code?: string; state?: string; error?: string };
    if (q.error) return fail('cancelled');
    if (!q.code || !q.state || q.state.length > 100) return fail('invalid');
    const flow = (
      await asApp(runtime, (c) =>
        c.query<{ provider_id: string; verifier: string; nonce: string; return_to: string }>(
          'select * from core.auth_flow_take($1,$2)',
          [q.state, sha(cookieOf(req, FLOW_COOKIE) ?? '')],
        ),
      )
    ).rows[0];
    if (!flow) return fail('expired');
    const p = await loadProvider(flow.provider_id);
    if (!p) return fail('provider');
    try {
      const disc = await discover(p);
      const tok = await fetcher(disc.token_endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: q.code,
          redirect_uri: redirectUri(),
          client_id: p.client_id,
          client_secret: open(p.client_secret_sealed),
          code_verifier: flow.verifier,
        }).toString(),
      });
      if (tok.status !== 200) return fail('token');
      const body = JSON.parse(await tok.text()) as { id_token?: string };
      if (!body.id_token) return fail('token');
      let jwks = await getJson<JSONWebKeySet>(disc.jwks_uri);
      let who: Awaited<ReturnType<typeof verifyIdToken>>;
      try {
        who = await verifyIdToken(p, disc, jwks, body.id_token, flow.nonce);
      } catch (err) {
        // The provider may have rotated its keys: fetch them once more.
        if (!/no applicable key|JWKSNoMatchingKey/i.test(String((err as Error).message ?? err)))
          throw err;
        cache.delete(disc.jwks_uri);
        jwks = await getJson<JSONWebKeySet>(disc.jwks_uri);
        who = await verifyIdToken(p, disc, jwks, body.id_token, flow.nonce);
      }
      // Narrowed domains apply to people linked before, too.
      const dom = who.email?.split('@')[1] ?? '';
      if (p.domains.length && !p.domains.includes(dom)) return fail('not_invited');
      let userId = (
        await asApp(runtime, (c) =>
          c.query<{ id: string | null }>('select core.auth_identity_resolve($1,$2,$3,$4) as id', [
            p.id,
            who.subject,
            who.email,
            who.emailOk,
          ]),
        )
      ).rows[0]?.id;
      // Open sign-up: a verified identity nobody has gets a new person with a demo company of
      // their own, and nothing else (joining a real company still takes an owner's invitation).
      if (!userId && openSignup() && who.emailOk && who.email) {
        const lang = 'en'; // English first: a US demo company; the person switches the app to Hebrew.
        const made = (
          await asApp(runtime, (c) =>
            c.query<{ user_id: string; company_id: string }>(
              'select * from core.signup_self($1,$2,$3,$4,$5)',
              [p.id, who.subject, who.email, who.name ?? '', lang],
            ),
          )
        ).rows[0];
        if (made) {
          await withSession(
            runtime,
            { principalId: made.user_id, companyIds: [made.company_id] },
            (c) => setupBooks(c, made.company_id, 'USD'),
          );
          userId = made.user_id;
          await noteSignup(made.user_id, who, p.kind, req);
          // The source belongs to this sign-up only (a shared computer may sign up someone else).
          reply.header('set-cookie', 'erp4_src=; Path=/; Max-Age=0; SameSite=Lax');
        }
      }
      await asApp(runtime, (c) =>
        c.query('select core.auth_attempt($1,$2,$3)', [
          who.email ?? '',
          addressKey(req.ip),
          Boolean(userId),
        ]),
      );
      if (!userId) return fail('not_invited');
      await startSession(runtime, req, reply, userId, p.kind);
      return reply.redirect(safeReturn(flow.return_to));
    } catch {
      return fail('verify');
    }
  });

  // ---- Forgot password: a link by e-mail (Resend), the same answer whether or not the e-mail exists ----
  const forgotHits = new Map<string, number[]>();
  app.post('/v1/auth/forgot', async (req, reply) => {
    const x = z.object({ email: z.email().max(200) }).parse(req.body);
    const email = x.email.trim().toLowerCase();
    // 5 requests per address in 15 minutes.
    const key = addressKey(req.ip);
    const now = Date.now();
    const recent = (forgotHits.get(key) ?? []).filter((t) => now - t < 15 * 60_000);
    if (recent.length >= 5) return tooMany(reply);
    forgotHits.set(key, [...recent, now]);
    if (forgotHits.size > 10_000) forgotHits.clear();
    const mailKey = process.env['ERP4_RESEND_API_KEY'];
    if (mailKey) {
      const token = b64url(randomBytes(32));
      const to = (
        await asApp(runtime, (c) =>
          c.query<{ email: string | null }>('select core.auth_reset_self($1,$2,$3) as email', [
            email,
            sha(token),
            2,
          ]),
        )
      ).rows[0]?.email;
      if (to) {
        const link = `${publicUrl()}/?set_password=${token}`;
        // An English-speaking person gets the mail in English only; Hebrew keeps both languages.
        const en =
          (
            await asApp(runtime, (c) =>
              c.query<{ locale: string }>(
                'select locale from core.app_user where lower(email) = lower($1) limit 1',
                [to],
              ),
            )
          ).rows[0]?.locale === 'en';
        const english = `<div dir="ltr" style="font-family:system-ui;font-size:${en ? 15 : 13}px${en ? '' : ';color:#666'}">
<p>Someone asked to reset your ERP4 password. <a href="${link}">Choose a new password</a> (valid for 2 hours, once). If it wasn't you, ignore this e-mail.</p></div>`;
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${mailKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            from: process.env['ERP4_MAIL_FROM'] ?? 'ERP4 <onboarding@resend.dev>',
            to: [to],
            subject: en ? 'ERP4: Reset your password' : 'ERP4: איפוס סיסמה / Reset your password',
            html: en
              ? english
              : `<div dir="rtl" style="font-family:system-ui;font-size:15px">
<p>קיבלנו בקשה לאיפוס הסיסמה שלך ב-ERP4.</p>
<p><a href="${link}">לבחירת סיסמה חדשה</a> (הקישור תקף לשעתיים, לשימוש אחד).</p>
<p>אם לא ביקשת, אפשר להתעלם מהמייל.</p></div>
${english}`,
          }),
        }).catch(() => undefined);
      }
    }
    // Whether mail is set up tells the page what to say; whether the e-mail exists is never told.
    return { ok: true, mail: Boolean(mailKey) };
  });

  // ---- Set-password links (invitation or reset) ----
  app.get('/v1/auth/reset/:token', async (req, reply) => {
    const token = z
      .string()
      .regex(/^[A-Za-z0-9_-]{40,80}$/)
      .parse((req.params as { token: string }).token);
    const r = await asApp(runtime, (c) =>
      c.query<{ email: string | null }>('select core.auth_reset_peek($1) as email', [sha(token)]),
    );
    const email = r.rows[0]?.email;
    if (!email) return reply.code(404).send({ error: 'expired' });
    return { email };
  });
  app.post('/v1/auth/reset', async (req, reply) => {
    const x = z
      .object({ token: z.string().regex(/^[A-Za-z0-9_-]{40,80}$/), password: passwordRule })
      .parse(req.body);
    // The token first: no hashing for random tokens.
    const live = await asApp(runtime, (c) =>
      c.query<{ email: string | null }>('select core.auth_reset_peek($1) as email', [sha(x.token)]),
    );
    if (!live.rows[0]?.email) return reply.code(404).send({ error: 'expired' });
    const hash = await hashPassword(x.password);
    const userId = await asApp(runtime, async (c) => {
      const u = (
        await c.query<{ id: string | null }>('select core.auth_reset_use($1) as id', [sha(x.token)])
      ).rows[0]?.id;
      if (u) await c.query('select core.auth_set_password($1,$2)', [u, hash]);
      return u;
    });
    if (!userId) return reply.code(404).send({ error: 'expired' });
    await startSession(runtime, req, reply, userId, 'password');
    return { ok: true };
  });

  // ---- Owners: people and login settings ----
  const person = async (req: FastifyRequest, reply: FastifyReply) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    if (a.agent) {
      // Tokens never manage login.
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return a;
  };
  const refused = (reply: FastifyReply, err: unknown) => {
    const m = (err as { message?: string }).message ?? '';
    if (/only an owner|only the company owner|only the installation admin/.test(m))
      return reply.code(403).send({ error: 'forbidden', message: m });
    throw err;
  };

  // The language the person works in (the app saves it on every switch): e-mails and pages the
  // server writes to them follow it.
  app.post('/v1/auth/me/locale', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const x = z.object({ locale: z.enum(['he', 'en']) }).safeParse(req.body);
    if (!x.success) return reply.code(400).send({ error: 'bad_request' });
    await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
      c.query('select core.user_set_locale($1,$2)', [a.userId, x.data.locale]),
    );
    return { locale: x.data.locale };
  });

  app.get('/v1/auth/people', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const companyId = z.uuid().parse((req.query as { companyId?: string }).companyId);
    try {
      return (
        await asApp(runtime, (c) =>
          c.query('select * from core.auth_people($1,$2)', [a.userId, companyId]),
        )
      ).rows;
    } catch (err) {
      return refused(reply, err);
    }
  });

  app.post('/v1/auth/people/link', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const x = z.object({ userId: z.uuid() }).parse(req.body);
    const token = b64url(randomBytes(32));
    try {
      await asApp(runtime, (c) =>
        c.query('select core.auth_reset_create($1,$2,$3,$4)', [a.userId, x.userId, sha(token), 72]),
      );
    } catch (err) {
      return refused(reply, err);
    }
    // Shown once to the owner, who sends it to the person.
    return { url: `${publicUrl()}/?set_password=${token}`, hours: 72 };
  });

  // Who opened an account, newest first (the installation admin only).
  app.get('/v1/auth/signups', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    try {
      const r = await asApp(runtime, (c) =>
        c.query('select * from core.signup_list($1,$2)', [a.userId, 500]),
      );
      return { signups: r.rows };
    } catch (err) {
      return refused(reply, err);
    }
  });

  // Sends a sample sign-up notice, so the installation admin can check the e-mail setup.
  app.post('/v1/auth/signups/test', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    try {
      await asApp(runtime, (c) => c.query('select * from core.signup_list($1,$2)', [a.userId, 1]));
    } catch (err) {
      return refused(reply, err);
    }
    try {
      return await signupMail(
        {
          email: 'new.person@example.com',
          name: 'Test Person',
          workspace: 'example.com',
          locale: 'en',
        },
        'google',
        process.env['ERP4_EDITION'] || 'erp',
        { utm_source: 'test' },
        req.ip,
        String(req.headers['user-agent'] ?? '').slice(0, 400),
        true,
      );
    } catch {
      return { sent: false, reason: 'the mail service could not be reached' };
    }
  });

  app.get('/v1/auth/providers/admin', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    try {
      const r = await asApp(runtime, (c) =>
        c.query('select * from core.auth_provider_list($1)', [a.userId]),
      );
      return { providers: r.rows, redirectUri: redirectUri() };
    } catch (err) {
      return refused(reply, err);
    }
  });

  app.post('/v1/auth/providers/admin', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const x = z
      .object({
        id: z.uuid().optional(),
        kind: z.enum(['google', 'microsoft', 'oidc']),
        label: z.string().trim().min(1).max(80),
        issuer: z
          .string()
          .regex(/^https:\/\/[^\s]{3,300}$/)
          .optional(),
        clientId: z.string().trim().min(1).max(300),
        clientSecret: z.string().min(1).max(500).optional(),
        tenant: z
          .string()
          .regex(/^[A-Za-z0-9.-]{1,100}$/)
          .optional(),
        domains: z
          .array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/))
          .max(50)
          .default([]),
        enabled: z.boolean().default(true),
      })
      .parse(req.body);
    // Company SSO is part of ERP4 Custom (ADR-0002); the license says whether it may be set up.
    if (x.kind === 'oidc') opts.license?.assertWritable('sso');
    if (x.kind === 'oidc' && !x.issuer)
      return reply
        .code(400)
        .send({ error: 'invalid', message: 'an SSO provider needs its issuer URL' });
    const issuer = issuerFor(x.kind, x.issuer ?? '', x.tenant ?? null);
    // The provider must answer with OpenID configuration before it is saved.
    try {
      const d = await getJson<Discovery>(`${issuer}/.well-known/openid-configuration`);
      if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri)
        throw new Error('incomplete');
    } catch {
      return reply.code(422).send({
        error: 'rejected',
        message: 'the provider did not answer with OpenID configuration',
      });
    }
    try {
      const r = await asApp(runtime, (c) =>
        c.query<{ id: string }>(
          'select core.auth_provider_save($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as id',
          [
            a.userId,
            x.id ?? null,
            x.kind,
            x.label,
            issuer,
            x.clientId,
            x.clientSecret ? seal(x.clientSecret) : null,
            x.tenant ?? null,
            x.domains,
            x.enabled,
          ],
        ),
      );
      return { id: r.rows[0]?.id };
    } catch (err) {
      return refused(reply, err);
    }
  });
}
