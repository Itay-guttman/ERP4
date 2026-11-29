// The web server: sessions, sign-in with ERP4, and a page helper. Your screens live in server.js.

import { createServer } from 'node:http';
import { ERP4Client, esc, random } from './erp4.js';

const sessions = new Map(); // sid → { verifier, state, tokens, me, companyId, csrf, seen }
const DAY = 86_400_000;

function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim().split('='))
      .filter(([k]) => k)
      .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]),
  );
}

async function form(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Error('form too large');
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

/**
 * Starts the app. `routes` maps "GET /path" or "POST /path/:id" to handlers that get
 * { req, url, params, body, erp4, session, page } and return HTML (or { redirect }).
 */
const TEXT = {
  en: {
    signOut: 'Sign out',
    signIn: 'Sign in',
    signInLead: 'Sign in with your ERP4 account to continue.',
    signInErp4: 'Sign in with ERP4',
    notFinished: 'Sign-in did not finish',
    again: 'Try again',
    notFound: 'Not found.',
    back: 'Back',
  },
  he: {
    signOut: 'יציאה',
    signIn: 'כניסה',
    signInLead: 'נכנסים עם חשבון ERP4 כדי להמשיך.',
    signInErp4: 'כניסה עם ERP4',
    notFinished: 'הכניסה לא הושלמה',
    again: 'לנסות שוב',
    notFound: 'הדף לא נמצא.',
    back: 'חזרה',
  },
};

/** The app's language: LANG=he for Hebrew (right to left), English otherwise. */
export const lang = process.env.LANG_UI === 'he' ? 'he' : 'en';
const tx = TEXT[lang];

export function startApp({ name, routes, styles = '' }) {
  const appUrl = process.env.APP_URL ?? `http://localhost:${process.env.PORT ?? 4310}`;
  const erp4 = new ERP4Client({
    erp4Url: process.env.ERP4_URL ?? 'http://localhost:5173',
    appUrl,
    appName: name,
  });
  const secure = appUrl.startsWith('https:');

  const page = (session, title, body) => `<!doctype html>
<html lang="${lang}" dir="${lang === 'he' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(name)}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#0a0a0a;--muted:#666;--line:#e6e6e6;--panel:#fafafa;--brand:#5b5bf6}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#f5f5f5;--muted:#999;--line:#262626;--panel:#141414}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line)}
header b{font-size:15px}header nav{display:flex;gap:4px;flex:1}header a{color:var(--muted);text-decoration:none;padding:6px 10px;border-radius:8px}
header a:hover,header a.on{color:var(--fg);background:var(--panel)}main{max-width:960px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 12px}table{width:100%;border-collapse:collapse}th,td{text-align:start;padding:10px 8px;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--muted);font-weight:500}.card{border:1px solid var(--line);border-radius:12px;padding:16px;background:var(--panel)}
.muted{color:var(--muted)}button,.btn{font:inherit;border:1px solid var(--line);background:var(--bg);color:var(--fg);padding:8px 12px;border-radius:8px;cursor:pointer;text-decoration:none;display:inline-block}
.primary{background:var(--brand);border-color:var(--brand);color:#fff}input,select{font:inherit;padding:7px 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
.pill{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line)}.err{color:#d33}
${styles}
</style></head><body>
<header><b>${esc(name)}</b><nav>${
    session?.tokens
      ? Object.keys(routes)
          .filter((k) => k.startsWith('GET ') && routes[k].nav)
          .map((k) => {
            const path = k.slice(4);
            return `<a href="${esc(path)}">${esc(routes[k].nav)}</a>`;
          })
          .join('')
      : ''
  }</nav>${session?.tokens ? `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(session.csrf)}"><button>${tx.signOut}</button></form>` : ''}</header>
<main>${body}</main></body></html>`;

  const match = (method, path) => {
    for (const [k, h] of Object.entries(routes)) {
      const [m, pattern] = k.split(' ');
      if (m !== method) continue;
      const names = [];
      const re = new RegExp(
        `^${pattern.replace(/:[a-zA-Z]+/g, (s) => (names.push(s.slice(1)), '([^/]+)'))}$`,
      );
      const hit = path.match(re);
      if (hit)
        return {
          h,
          params: Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(hit[i + 1])])),
        };
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    const send = (code, html, headers = {}) => {
      res.writeHead(code, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'same-origin',
        ...headers,
      });
      res.end(html);
    };
    const redirect = (to, extra = {}) => send(303, '', { location: to, ...extra });
    let sid;
    try {
      const url = new URL(req.url ?? '/', appUrl);
      sid = cookies(req).sid;
      let session = sid && sessions.get(sid);
      // A session is kept only from sign-in on; other visitors get a throwaway one.
      if (!session) {
        sid = undefined;
        session = { csrf: random(16) };
      }
      session.seen = Date.now();
      const cookieFor = (id) => ({
        'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}`,
      });
      let setCookie = sid ? cookieFor(sid) : {};

      if (req.method === 'GET' && url.pathname === '/login') {
        const a = await erp4.authorizeUrl();
        if (!sid) {
          sid = random();
          sessions.set(sid, session);
          setCookie = cookieFor(sid);
        }
        session.verifier = a.verifier;
        session.state = a.state;
        return redirect(a.url, setCookie);
      }
      if (req.method === 'GET' && url.pathname === '/callback') {
        const error = url.searchParams.get('error');
        if (error || url.searchParams.get('state') !== session.state || !session.verifier)
          return send(
            400,
            page(
              null,
              'Sign-in',
              `<p class="err">${tx.notFinished}${error ? `: ${esc(error)}` : ''}.</p><a class="btn" href="/login">${tx.again}</a>`,
            ),
            setCookie,
          );
        const tokens = await erp4.exchange(url.searchParams.get('code'), session.verifier);
        // A new session id at sign-in, so an id planted before it is worth nothing.
        sessions.delete(sid);
        sid = random();
        session = { csrf: random(16), seen: Date.now(), tokens };
        sessions.set(sid, session);
        session.me = await erp4.me(session.tokens);
        session.companyId = session.me.companyIds[0];
        return redirect('/', cookieFor(sid));
      }

      const body = req.method === 'POST' ? await form(req) : {};
      if (req.method === 'POST' && body.csrf !== session.csrf) return send(403, 'Forbidden');
      if (req.method === 'POST' && url.pathname === '/logout') {
        sessions.delete(sid);
        return redirect('/', { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
      }
      if (!session.tokens)
        return send(
          200,
          page(
            null,
            tx.signIn,
            `<div class="card"><h1>${esc(name)}</h1><p class="muted">${tx.signInLead}</p><a class="btn primary" href="/login">${tx.signInErp4}</a></div>`,
          ),
          setCookie,
        );
      try {
        // One refresh at a time per session: refresh tokens rotate, and ERP4 ends a connection
        // whose refresh token is used twice.
        session.refreshing ??= erp4.fresh(session.tokens).finally(() => {
          session.refreshing = undefined;
        });
        session.tokens = await session.refreshing;
      } catch (e) {
        // The connection ended (revoked in ERP4, or the app removed): sign in again. Anything
        // else (ERP4 down, a network error) is shown as an error and the session stays.
        if (e.code !== 'invalid_grant' && e.status !== 401) throw e;
        session.tokens = undefined;
        return redirect('/login', setCookie);
      }

      const m = match(req.method, url.pathname);
      if (!m) return send(404, page(session, tx.notFound, `<p>${tx.notFound}</p>`), setCookie);
      const out = await m.h({
        req,
        url,
        params: m.params,
        body,
        erp4,
        session,
        page: (t, b) => page(session, t, b),
      });
      if (out && typeof out === 'object' && out.redirect) return redirect(out.redirect, setCookie);
      return send(200, out, setCookie);
    } catch (e) {
      // ERP4 refused the token (revoked meanwhile): sign in again.
      if (e.status === 401 && sid && sessions.get(sid)) {
        sessions.get(sid).tokens = undefined;
        return redirect('/login');
      }
      console.error(e);
      return send(
        500,
        page(
          null,
          'Error',
          `<p class="err">${esc(e.message)}</p><a class="btn" href="/">${tx.back}</a>`,
        ),
      );
    }
  });
  // Sessions idle for a day are dropped.
  setInterval(() => {
    for (const [k, s] of sessions) if (Date.now() - s.seen > DAY) sessions.delete(k);
  }, 3_600_000).unref();
  const port = Number(process.env.PORT ?? 4310);
  server.listen(port, () => console.log(`${name} on ${appUrl} (ERP4 at ${erp4.erp4Url})`));
  return server;
}

export { esc };
