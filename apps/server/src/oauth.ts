import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { withSession } from '@erp4/kernel';
import type { Deps } from './api-surface.ts';
import { asApp, browserSession } from './auth.ts';
import { esc } from './documents.ts';

/**
 * OAuth 2.1 for the MCP server, as the MCP authorization spec describes, so Claude (claude.ai,
 * Claude Desktop, Claude Code), ChatGPT and Codex connect to ERP4 with a URL and a login:
 * - protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414);
 * - dynamic client registration (RFC 7591), public clients, exact redirect URIs;
 * - authorization code + PKCE S256 only; the person logs in to ERP4, picks the companies and
 *   read-only or read-write (writes wait for approval by default), and approves;
 * - the access token is an ordinary agent token (1 hour), with a rotating refresh token
 *   (60 days, reuse revokes the grant). Revoking the token in ERP4 ends the connection.
 */

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64url = (b: Buffer) => b.toString('base64url');
const ACCESS_SECONDS = 3600;
export const publicBase = () =>
  (process.env['ERP4_PUBLIC_URL'] ?? 'http://localhost:5173').replace(/\/$/, '');
export const mcpResource = () => `${publicBase()}/mcp`;
/** The REST API, for ERP4 apps an owner installed (Apps): asked for with resource=<base>/v1. */
export const apiResource = () => `${publicBase()}/v1`;
const knownResource = (r: string) => [mcpResource(), apiResource()].includes(r.replace(/\/$/, ''));
export const resourceMetadataUrl = () => `${publicBase()}/.well-known/oauth-protected-resource`;

/**
 * Redirect URIs: https anywhere; http only on this machine (CLI clients like Codex); or a
 * desktop app's private scheme (RFC 8252: reverse-DNS style, or cursor / vscode / windsurf).
 */
const APP_SCHEMES = ['cursor', 'vscode', 'vscode-insiders', 'windsurf', 'claude'];
const redirectOk = (u: string) => {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    if (x.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
    const scheme = x.protocol.slice(0, -1);
    if (['javascript', 'data', 'file', 'blob', 'about', 'ftp', 'ws', 'wss'].includes(scheme))
      return false;
    return APP_SCHEMES.includes(scheme) || /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(scheme);
  } catch {
    return false;
  }
};

/** Return addresses of the AI clients we know; anything else is marked as unverified. */
const KNOWN_HOSTS = [
  'claude.ai',
  'claude.com',
  'chatgpt.com',
  'chat.openai.com',
  'platform.openai.com',
];
const knownRedirect = (u: string) => {
  try {
    const x = new URL(u);
    if (x.protocol === 'https:')
      return KNOWN_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith(`.${h}`));
    return x.protocol !== 'http:' || ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
  } catch {
    return false;
  }
};
const hostOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.host || x.protocol;
  } catch {
    return u;
  }
};
/** Cross-origin reads of discovery and token endpoints (browser-based MCP clients). */
const cors = (reply: FastifyReply) =>
  reply
    .header('access-control-allow-origin', '*')
    .header('access-control-allow-methods', 'GET, POST, OPTIONS')
    .header('access-control-allow-headers', 'content-type, authorization, mcp-protocol-version');

const oauthError = (reply: FastifyReply, code: number, error: string, description: string) =>
  reply
    .code(code)
    .header('cache-control', 'no-store')
    .send({ error, error_description: description });

async function issueToken(
  deps: Deps,
  g: {
    userId: string;
    companyIds: string[];
    canWrite: boolean;
    writeMode: string;
    clientName: string;
  },
): Promise<{ id: string; token: string }> {
  const token = `erp4_${b64url(randomBytes(32))}`;
  const id = await withSession(
    deps.runtime,
    { principalId: g.userId, companyIds: g.companyIds },
    async (c) =>
      (
        await c.query<{ id: string }>(
          `insert into core.api_token (user_id, name, company_ids, token_hash, token_prefix, can_write, commands, expires_at, write_mode)
           values ($1,$2,$3,$4,$5,$6,null, now() + make_interval(secs => $7), $8) returning id`,
          [
            g.userId,
            `${g.clientName} (OAuth)`.slice(0, 100),
            g.companyIds,
            sha(token),
            token.slice(0, 12),
            g.canWrite,
            ACCESS_SECONDS,
            g.writeMode,
          ],
        )
      ).rows[0]?.id as string,
  );
  return { id, token };
}

/** Where an app may get the API: https, or http only while ERP4 itself runs on this machine. */
const apiOriginOk = (origin: string) =>
  origin.startsWith('https:') ||
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(publicBase());

/** The page language: Hebrew only for a person or browser that asks for it, else English. */
export const pageLang = (
  locale: string | null | undefined,
  acceptLanguage: string | undefined,
): 'he' | 'en' => {
  if (locale === 'he' || locale === 'en') return locale;
  const first = (acceptLanguage ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  return first === 'he' || first.startsWith('he-') || first === 'iw' || first.startsWith('iw-')
    ? 'he'
    : 'en';
};

function consentPage(x: {
  lang: 'he' | 'en';
  client: string;
  host: string;
  verified: boolean;
  /** Asking for the REST API: the installed app it matched, or none (refused on approval). */
  api?: { app: string | null };
  companies: { id: string; code: string; name_he: string; name_en: string | null }[];
  form: Record<string, string>;
}): string {
  const en = x.lang === 'en';
  const L = (he: string, e: string) => (en ? e : he);
  const hidden = Object.entries(x.form)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  const client = esc(x.client);
  return `<!doctype html><html lang="${en ? 'en' : 'he'}" dir="${en ? 'ltr' : 'rtl'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${L(`חיבור ${client} ל-ERP4`, `Connect ${client} to ERP4`)}</title>
<style>
:root{color-scheme:light dark;--bg:#0b0b0c;--panel:#141416;--line:#2a2a2e;--fg:#f4f4f5;--mut:#a1a1aa;--a:#8b5cf6}
@media (prefers-color-scheme:light){:root{--bg:#f6f6f7;--panel:#fff;--line:#e4e4e7;--fg:#18181b;--mut:#71717a}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Arial,sans-serif;padding:16px}
.host{margin:10px 0 8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font-size:15px}
.ok{font-size:11px;padding:1px 8px;border-radius:99px;background:#16a34a22;color:#16a34a}
.warn{font-size:11px;padding:1px 8px;border-radius:99px;background:#dc262622;color:#dc2626}
.alert{margin:8px 0;padding:10px 12px;border-radius:10px;background:#dc262614;color:#dc2626;font-size:13px}
.card{width:100%;max-width:420px;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:28px}
h1{font-size:18px;margin:0 0 6px}.mut{color:var(--mut);font-size:13px}
fieldset{border:1px solid var(--line);border-radius:10px;margin:16px 0 0;padding:10px 14px}legend{font-size:12px;color:var(--mut);padding:0 4px}
label{display:flex;gap:8px;align-items:flex-start;padding:5px 0}.row{display:flex;gap:8px;margin-top:20px}
button{flex:1;height:40px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg);font:inherit;font-weight:600;cursor:pointer}
button.go{background:var(--a);border-color:var(--a);color:#fff}
</style></head><body><form class="card" method="post" action="/v1/oauth/authorize">
<h1>${L(`לחבר את ${client} ל-ERP4?`, `Connect ${client} to ERP4?`)}</h1>
<div class="host"><span class="mut">${L('האישור יישלח אל', 'The approval will be sent to')}</span> <b dir="ltr">${esc(x.host)}</b> ${x.verified ? `<span class="ok">${L('מוכר', 'Recognized')}</span>` : `<span class="warn">${L('לא מוכר', 'Not recognized')}</span>`}</div>
${x.api ? (x.api.app ? `<div class="mut">${L('אפליקציה שמותקנת בחברה:', 'An app installed in the company:')} <b>${esc(x.api.app)}</b>. ${L('היא מבקשת גישה ל-API של ERP4.', 'It asks for access to the ERP4 API.')}</div>` : `<div class="alert">${L('האפליקציה מבקשת גישה ל-API, אבל היא לא מותקנת בחברות שלך בכתובת הזו. בעלים מתקינים אותה ב-ERP4 (אפליקציות) קודם, אחרת הגישה תיחסם.', 'The app asks for access to the API, but it is not installed at this address in your companies. An owner installs it in ERP4 (Apps) first; otherwise access will be blocked.')}</div>`) : ''}
${x.verified ? '' : `<div class="alert">${L('האפליקציה הזו לא מזוהה. אשרו רק אם אתם יודעים שהכתובת למעלה שייכת לכלי שאתם מחברים. השם שמופיע בכותרת נבחר על ידי מי שרשם אותה.', 'This app is not recognized. Approve only if you know the address above belongs to the tool you are connecting. The name in the title was chosen by whoever registered it.')}</div>`}
<div class="mut">${L('האפליקציה תפעל בשמך, רק בחברות שתבחר, ותירשם ביומן הביקורת.', 'The app will act on your behalf, only in the companies you choose, and will be recorded in the audit log.')}</div>
<fieldset><legend>${L('חברות', 'Companies')}</legend>${x.companies.map((c, i) => `<label><input type="checkbox" name="company" value="${esc(c.id)}"${i === 0 ? ' checked' : ''}> ${esc(en ? c.name_en || c.name_he : c.name_he)} <span class="mut" dir="ltr">${esc(c.code)}</span></label>`).join('')}</fieldset>
<fieldset><legend>${L('הרשאה', 'Access')}</legend>
<label><input type="radio" name="access" value="read" checked> ${L('קריאה בלבד', 'Read only')}</label>
<label><input type="radio" name="access" value="approval"> ${L('קריאה וכתיבה, כל שינוי מחכה לאישור שלך', 'Read and write, every change waits for your approval')}</label>
<label><input type="radio" name="access" value="direct"> ${L('קריאה וכתיבה ישירה', 'Read and write directly')}</label>
</fieldset>${hidden}
<div class="row"><button class="go" name="decision" value="allow">${L('אישור', 'Allow')}</button><button name="decision" value="deny">${L('ביטול', 'Cancel')}</button></div>
<p class="mut">${L('אפשר לבטל את החיבור בכל רגע ב-ERP4: הגדרות ← מפתחים.', 'You can disconnect at any time in ERP4: Settings → Developers.')}</p>
</form></body></html>`;
}

/** A plain page for errors that must not redirect anywhere (unknown app or redirect). */
const errorPage = (reply: FastifyReply, lang: 'he' | 'en', code: number, he: string, en: string) =>
  reply
    .code(code)
    .header('cache-control', 'no-store')
    .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
    .type('text/html; charset=utf-8')
    .send(
      `<!doctype html><html lang="${lang}" dir="${lang === 'he' ? 'rtl' : 'ltr'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ERP4</title>` +
        `<body style="font:15px system-ui;max-width:440px;margin:15vh auto;padding:0 16px;color:#222">` +
        `<h1 style="font-size:18px">${lang === 'he' ? he : en}</h1>` +
        `<p style="color:#666">${lang === 'he' ? 'חזרו לאפליקציה והתחילו את החיבור מחדש.' : 'Go back to the app and connect again.'}</p></body></html>`,
    );

/** The consent token's stored hash, bound to the request it was shown for. */
const consentHash = (form: string, ...params: string[]) =>
  sha([form, ...params].map((v) => v.replace(/\|/g, '%7C')).join('|'));

export function registerOAuth(deps: Deps): void {
  const { app, runtime } = deps;
  // OAuth sends forms (application/x-www-form-urlencoded).
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 32 * 1024 },
    (_req, body, done) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(String(body))) {
        const prev = out[k];
        out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
      }
      done(null, out);
    },
  );

  const protectedResource = async () => ({
    resource: mcpResource(),
    authorization_servers: [publicBase()],
    scopes_supported: ['erp4'],
    bearer_methods_supported: ['header'],
    resource_name: 'ERP4',
  });
  app.get('/.well-known/oauth-protected-resource', async (_req, reply) => {
    cors(reply);
    return protectedResource();
  });
  app.get('/.well-known/oauth-protected-resource/mcp', async (_req, reply) => {
    cors(reply);
    return protectedResource();
  });
  const asMeta = async () => ({
    issuer: publicBase(),
    authorization_endpoint: `${publicBase()}/v1/oauth/authorize`,
    token_endpoint: `${publicBase()}/v1/oauth/token`,
    registration_endpoint: `${publicBase()}/v1/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['erp4'],
  });
  app.get('/.well-known/oauth-authorization-server', async (_req, reply) => {
    cors(reply);
    return asMeta();
  });
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
    '/v1/oauth/register',
    '/v1/oauth/token',
  ])
    app.options(path, async (_req, reply) => cors(reply).code(204).send());

  // Dynamic client registration (public clients).
  app.post('/v1/oauth/register', async (req, reply) => {
    const x = z
      .object({
        client_name: z.string().trim().min(1).max(100).optional(),
        redirect_uris: z.array(z.string().max(500)).min(1).max(10),
        token_endpoint_auth_method: z.string().optional(),
      })
      .safeParse(req.body);
    if (!x.success)
      return oauthError(reply, 400, 'invalid_client_metadata', 'redirect_uris required');
    // Public clients only (PKCE); a client asking for a secret-based method is told so.
    if (x.data.token_endpoint_auth_method && x.data.token_endpoint_auth_method !== 'none')
      return oauthError(
        reply,
        400,
        'invalid_client_metadata',
        'only token_endpoint_auth_method "none" (public client with PKCE) is supported',
      );
    if (!x.data.redirect_uris.every(redirectOk))
      return oauthError(reply, 400, 'invalid_redirect_uri', 'https, or http on localhost only');
    const id = `c_${b64url(randomBytes(24))}`;
    const name = x.data.client_name ?? 'AI client';
    try {
      await asApp(runtime, (c) =>
        c.query('select core.oauth_register($1,$2,$3,$4)', [
          id,
          name,
          x.data.redirect_uris,
          req.ip,
        ]),
      );
    } catch {
      return oauthError(reply, 429, 'temporarily_unavailable', 'too many registrations');
    }
    return reply.code(201).send({
      client_id: id,
      client_name: name,
      redirect_uris: x.data.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  const authParams = z.object({
    response_type: z.literal('code'),
    client_id: z.string().max(80),
    redirect_uri: z.string().max(500),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
    code_challenge_method: z.literal('S256'),
    state: z.string().max(500).optional(),
    scope: z.string().max(200).optional(),
    resource: z.string().max(500).optional(),
  });
  const loadClient = async (id: string) =>
    (
      await asApp(runtime, (c) =>
        c.query<{ id: string; name: string; redirect_uris: string[] }>(
          'select * from core.oauth_client_get($1)',
          [id],
        ),
      )
    ).rows[0];

  /** Apps installed in these companies (of this person) at this sign-in origin. */
  const installedAt = (userId: string, companyIds: string[], origin: string) =>
    withSession(runtime, { principalId: userId, companyIds }, async (c) =>
      (
        await c.query<{ company_id: string; url: string; name: string; access: string }>(
          `select company_id, manifest->>'url' as url, manifest->>'name' as name,
                  manifest->>'access' as access
             from ui.app_install where company_id = any ($1::uuid[]) and removed_at is null`,
          [companyIds],
        )
      ).rows.filter((r) => {
        try {
          return new URL(r.url).origin === origin;
        } catch {
          return false;
        }
      }),
    );

  // The approval page (the person must be logged in to ERP4 in this browser).
  app.get('/v1/oauth/authorize', async (req, reply) => {
    const raw = req.query as Record<string, string>;
    const client = raw.client_id ? await loadClient(raw.client_id) : undefined;
    // Without a known client and an exact registered redirect, nothing is redirected anywhere.
    if (!client || !raw.redirect_uri || !client.redirect_uris.includes(raw.redirect_uri))
      return errorPage(
        reply,
        pageLang(null, req.headers['accept-language']),
        400,
        'האפליקציה לא מוכרת',
        'Unknown app or redirect address',
      );
    const back = (params: Record<string, string>) => {
      const u = new URL(raw.redirect_uri as string);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (raw.state) u.searchParams.set('state', raw.state);
      u.searchParams.set('iss', publicBase());
      return reply.redirect(u.toString());
    };
    const p = authParams.safeParse(raw);
    if (!p.success)
      return back({
        error: 'invalid_request',
        error_description: 'PKCE S256 and response_type=code are required',
      });
    if (p.data.resource && !knownResource(p.data.resource))
      return back({ error: 'invalid_target', error_description: 'unknown resource' });
    const s = await browserSession(runtime, req);
    if (!s) {
      const self = `/v1/oauth/authorize?${new URLSearchParams(raw).toString()}`;
      return reply.redirect(`/?login_return=${encodeURIComponent(self)}`);
    }
    const { companies, locale } = await withSession(
      runtime,
      { principalId: s.userId, companyIds: s.companyIds },
      async (c) => ({
        companies: (
          await c.query<{ id: string; code: string; name_he: string; name_en: string | null }>(
            'select id, code, name_he, name_en from core.company where id = any ($1::uuid[]) order by code',
            [s.companyIds],
          )
        ).rows,
        // The person's language, else the browser's (pageLang).
        locale: (
          await c.query<{ locale: string | null }>(
            'select locale from core.app_user where id = $1',
            [s.userId],
          )
        ).rows[0]?.locale,
      }),
    );
    const wantsApiPage = (p.data.resource ?? '').replace(/\/$/, '') === apiResource();
    const matched = wantsApiPage
      ? await installedAt(s.userId, s.companyIds, new URL(p.data.redirect_uri).origin)
      : [];
    const form = b64url(randomBytes(24));
    await asApp(runtime, (c) =>
      c.query('select core.oauth_consent_put($1,$2)', [
        consentHash(
          form,
          p.data.client_id,
          p.data.redirect_uri,
          p.data.code_challenge,
          p.data.resource ?? '',
        ),
        s.sessionHash,
      ]),
    );
    return reply
      .header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY')
      .header(
        'content-security-policy',
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      )
      .type('text/html; charset=utf-8')
      .send(
        consentPage({
          lang: pageLang(locale, req.headers['accept-language']),
          client: client.name,
          host: hostOf(p.data.redirect_uri),
          verified: knownRedirect(p.data.redirect_uri) || matched.length > 0,
          ...(wantsApiPage ? { api: { app: matched[0]?.name ?? null } } : {}),
          companies,
          form: {
            consent: form,
            client_id: p.data.client_id,
            redirect_uri: p.data.redirect_uri,
            code_challenge: p.data.code_challenge,
            state: p.data.state ?? '',
            resource: p.data.resource ?? '',
          },
        }),
      );
  });

  app.post('/v1/oauth/authorize', async (req, reply) => {
    const b = req.body as Record<string, string | string[]>;
    const one = (k: string) =>
      (Array.isArray(b[k]) ? (b[k] as string[])[0] : (b[k] as string)) ?? '';
    const client = await loadClient(one('client_id'));
    const redirect = one('redirect_uri');
    if (!client || !client.redirect_uris.includes(redirect))
      return errorPage(
        reply,
        pageLang(null, req.headers['accept-language']),
        400,
        'האפליקציה לא מוכרת',
        'Unknown app or redirect address',
      );
    const back = (params: Record<string, string>) => {
      const u = new URL(redirect);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (one('state')) u.searchParams.set('state', one('state'));
      u.searchParams.set('iss', publicBase());
      return reply.redirect(u.toString(), 303);
    };
    const s = await browserSession(runtime, req);
    if (!s) return reply.code(401).type('text/plain; charset=utf-8').send('log in to ERP4 first');
    // The one-use form token proves this form came from our page in this browser session.
    const ok = (
      await asApp(runtime, (c) =>
        c.query<{ ok: boolean }>('select core.oauth_consent_take($1,$2) as ok', [
          // The token only works with the same client, redirect, PKCE challenge and resource
          // the page was shown for: a changed field in the form makes it fail.
          consentHash(one('consent'), client.id, redirect, one('code_challenge'), one('resource')),
          s.sessionHash,
        ]),
      )
    ).rows[0]?.ok;
    if (!ok)
      return reply
        .code(400)
        .type('text/plain; charset=utf-8')
        .send('this approval page expired; start again');
    if (one('decision') !== 'allow') return back({ error: 'access_denied' });
    const picked = (Array.isArray(b['company']) ? b['company'] : [b['company']]).filter(
      (x): x is string => typeof x === 'string' && s.companyIds.includes(x),
    );
    if (!picked.length)
      return back({ error: 'access_denied', error_description: 'no company chosen' });
    const access = one('access');
    const wantsApi = one('resource').replace(/\/$/, '') === apiResource();
    // An app whose manifest asks only to read never gets write access.
    let readOnly = false;
    if (wantsApi) {
      const origin = new URL(redirect).origin;
      if (!apiOriginOk(origin))
        return back({
          error: 'invalid_target',
          error_description: 'an app gets the API only from an https address',
        });
      const apps = await installedAt(s.userId, picked, origin);
      if (picked.some((id) => !apps.some((a) => a.company_id === id)))
        return back({
          error: 'invalid_target',
          error_description:
            'this app is not installed in the chosen company: an owner installs it in ERP4 (Apps) first',
        });
      readOnly = apps.some((a) => a.access !== 'write');
    }
    const code = b64url(randomBytes(32));
    await asApp(runtime, (c) =>
      c.query('select core.oauth_code_put($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
        sha(code),
        client.id,
        s.userId,
        redirect,
        one('code_challenge'),
        picked,
        !readOnly && (access === 'direct' || access === 'approval'),
        access === 'direct' ? 'direct' : 'approval',
        one('resource') || null,
      ]),
    );
    return back({ code });
  });

  // Connected apps: the person's own OAuth connections, and ending one (all its tokens end).
  const person = async (req: Parameters<Deps['actorOf']>[0], reply: FastifyReply) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    if (a.agent) {
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return a;
  };
  app.get('/v1/oauth/grants', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    return (
      await asApp(runtime, (c) => c.query('select * from core.oauth_grants_list($1)', [a.userId]))
    ).rows;
  });
  app.post<{ Params: { id: string } }>('/v1/oauth/grants/:id/revoke', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const ok = (
      await asApp(runtime, (c) =>
        c.query<{ ok: boolean }>('select core.oauth_grant_revoke($1,$2) as ok', [
          a.userId,
          z.uuid().parse(req.params.id),
        ]),
      )
    ).rows[0]?.ok;
    if (!ok) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  app.post('/v1/oauth/token', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string>;
    reply.header('cache-control', 'no-store');
    cors(reply);
    // The token is for this MCP server only (RFC 8707).
    if (b['resource'] && !knownResource(b['resource']))
      return oauthError(reply, 400, 'invalid_target', 'unknown resource');
    if (b['grant_type'] === 'authorization_code') {
      const row = (
        await asApp(runtime, (c) =>
          c.query<{
            client_id: string;
            user_id: string;
            redirect_uri: string;
            code_challenge: string;
            company_ids: string[];
            can_write: boolean;
            write_mode: string;
            resource: string | null;
          }>('select * from core.oauth_code_take($1,$2,$3)', [
            sha(String(b['code'] ?? '')),
            String(b['client_id'] ?? ''),
            String(b['redirect_uri'] ?? ''),
          ]),
        )
      ).rows[0];
      if (!row || row.client_id !== b['client_id'] || row.redirect_uri !== b['redirect_uri'])
        return oauthError(reply, 400, 'invalid_grant', 'unknown, used or expired code');
      const verifier = String(b['code_verifier'] ?? '');
      if (
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        b64url(createHash('sha256').update(verifier).digest()) !== row.code_challenge
      )
        return oauthError(reply, 400, 'invalid_grant', 'PKCE verification failed');
      const client = await loadClient(row.client_id);
      const refresh = `erp4r_${b64url(randomBytes(32))}`;
      // The grant first, so the token is born belonging to it.
      const grantId = (
        await asApp(runtime, (c) =>
          c.query<{ id: string }>('select core.oauth_grant_create($1,$2,$3,$4,$5,$6,$7) as id', [
            row.client_id,
            row.user_id,
            row.company_ids,
            row.can_write,
            row.write_mode,
            sha(refresh),
            (row.resource ?? '').replace(/\/$/, '') === apiResource() ? 'api' : 'mcp',
          ]),
        )
      ).rows[0]?.id as string;
      const t = await issueToken(deps, {
        userId: row.user_id,
        companyIds: row.company_ids,
        canWrite: row.can_write,
        writeMode: row.write_mode,
        clientName: client?.name ?? 'AI client',
      });
      await asApp(runtime, (c) =>
        c.query('select core.oauth_grant_set_token($1,$2)', [grantId, t.id]),
      );
      return {
        access_token: t.token,
        token_type: 'Bearer',
        expires_in: ACCESS_SECONDS,
        refresh_token: refresh,
        scope: 'erp4',
      };
    }
    if (b['grant_type'] === 'refresh_token') {
      const old = String(b['refresh_token'] ?? '');
      const clientId = String(b['client_id'] ?? '');
      const g = (
        await asApp(runtime, (c) =>
          c.query<{
            id: string;
            user_id: string;
            company_ids: string[];
            can_write: boolean;
            write_mode: string;
          }>('select * from core.oauth_grant_for_refresh($1,$2)', [sha(old), clientId]),
        )
      ).rows[0];
      if (!g) {
        // A refresh token used a second time: someone else has it; end the connection.
        await asApp(runtime, (c) =>
          c.query('select core.oauth_refresh_reuse($1,$2)', [sha(old), clientId]),
        );
        return oauthError(reply, 400, 'invalid_grant', 'refresh token is not valid');
      }
      const client = await loadClient(clientId);
      const t = await issueToken(deps, {
        userId: g.user_id,
        companyIds: g.company_ids,
        canWrite: g.can_write,
        writeMode: g.write_mode,
        clientName: client?.name ?? 'AI client',
      });
      const refresh = `erp4r_${b64url(randomBytes(32))}`;
      const rotated = (
        await asApp(runtime, (c) =>
          c.query<{ ok: boolean }>('select core.oauth_grant_rotate($1,$2,$3,$4) as ok', [
            g.id,
            sha(old),
            t.id,
            sha(refresh),
          ]),
        )
      ).rows[0]?.ok;
      if (!rotated) return oauthError(reply, 400, 'invalid_grant', 'refresh token is not valid');
      return {
        access_token: t.token,
        token_type: 'Bearer',
        expires_in: ACCESS_SECONDS,
        refresh_token: refresh,
        scope: 'erp4',
      };
    }
    return oauthError(reply, 400, 'unsupported_grant_type', 'authorization_code or refresh_token');
  });
}

/** For /mcp: tell clients where to log in (RFC 9728) when they come without a token. */
export function challenge(reply: FastifyReply, withToken = false): void {
  void reply.header(
    'www-authenticate',
    `Bearer${withToken ? ' error="invalid_token",' : ''} resource_metadata="${resourceMetadataUrl()}"`,
  );
}
