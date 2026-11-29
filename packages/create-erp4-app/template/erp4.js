// ERP4 sign-in (OAuth 2.1 with PKCE) and API calls, with no dependencies (Node 20+).
//
// The app registers itself with ERP4 the first time someone signs in (dynamic client
// registration), sends the person to ERP4 to log in and approve, and gets a token that acts as
// that person, in the companies they picked, with the access they chose. ERP4's rules apply to
// every call: company scoping, approvals for writes, the audit trail.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const b64url = (b) => b.toString('base64url');
export const random = (n = 32) => b64url(randomBytes(n));

export class ERP4Client {
  /**
   * @param {{ erp4Url: string, appUrl: string, appName: string, clientFile?: string }} o
   */
  constructor(o) {
    this.erp4Url = o.erp4Url.replace(/\/+$/, '');
    this.appUrl = o.appUrl.replace(/\/+$/, '');
    this.appName = o.appName;
    this.clientFile = o.clientFile ?? '.erp4-client.json';
    this.redirectUri = `${this.appUrl}/callback`;
    this.client = null;
  }

  /** This app's client id at ERP4 (registered once, kept in .erp4-client.json). */
  async clientId(fresh = false) {
    if (!fresh && this.client) return this.client.client_id;
    if (!fresh) {
      try {
        const saved = JSON.parse(await readFile(this.clientFile, 'utf8'));
        if (saved.erp4Url === this.erp4Url && saved.redirect_uri === this.redirectUri) {
          this.client = saved;
          return saved.client_id;
        }
      } catch {
        // Not registered yet.
      }
    }
    const r = await fetch(`${this.erp4Url}/v1/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: this.appName, redirect_uris: [this.redirectUri] }),
    });
    if (!r.ok) throw new Error(`ERP4 refused the app registration (${r.status})`);
    const c = await r.json();
    this.client = { ...c, erp4Url: this.erp4Url, redirect_uri: this.redirectUri };
    await writeFile(this.clientFile, JSON.stringify(this.client, null, 2));
    return c.client_id;
  }

  /** Where to send the person to sign in; keep `verifier` and `state` in their session. */
  async authorizeUrl() {
    const verifier = random(48);
    const state = random(16);
    const u = new URL(`${this.erp4Url}/v1/oauth/authorize`);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', await this.clientId());
    u.searchParams.set('redirect_uri', this.redirectUri);
    u.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('state', state);
    // The REST API: ERP4 grants it to apps an owner installed in the company (Apps).
    u.searchParams.set('resource', `${this.erp4Url}/v1`);
    return { url: u.toString(), verifier, state };
  }

  async #token(params) {
    const r = await fetch(`${this.erp4Url}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: await this.clientId(), ...params }).toString(),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok)
      throw Object.assign(
        new Error(body.error_description ?? body.error ?? `token error ${r.status}`),
        { status: r.status, code: body.error },
      );
    return {
      access: body.access_token,
      refresh: body.refresh_token,
      expiresAt: Date.now() + (body.expires_in - 60) * 1000,
    };
  }

  /** After ERP4 sends the person back: the code becomes tokens. */
  exchange(code, verifier) {
    return this.#token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: this.redirectUri,
    });
  }

  /** A fresh access token when the old one is about to expire (refresh tokens rotate). */
  async fresh(tokens) {
    if (tokens.expiresAt > Date.now()) return tokens;
    return this.#token({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
  }

  /** One API call as the signed-in person. ERP4's errors become exceptions with a message. */
  async call(tokens, method, path, { query, body, key } = {}) {
    const u = new URL(`${this.erp4Url}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, v);
    const r = await fetch(u, {
      method,
      headers: {
        authorization: `Bearer ${tokens.access}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok)
      throw Object.assign(new Error(data.message ?? data.error ?? r.statusText), {
        status: r.status,
      });
    return data;
  }

  /** Who the token acts as, and in which companies. */
  me(tokens) {
    return this.call(tokens, 'GET', '/v1/me');
  }

  /** A read (any GET in ERP4's catalog), in a company. */
  get(tokens, path, companyId, query = {}) {
    return this.call(tokens, 'GET', path, { query: { companyId, ...query } });
  }

  /** A write (any command in ERP4's catalog). Writes may wait for a person's approval in ERP4. */
  run(tokens, command, companyId, input, key = random(16)) {
    return this.call(tokens, 'POST', `/v1/commands/${encodeURIComponent(command)}`, {
      body: { companyId, ...input },
      key,
    });
  }
}

/** Escapes text for HTML. Every value from ERP4 goes through it before it is shown. */
export const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
