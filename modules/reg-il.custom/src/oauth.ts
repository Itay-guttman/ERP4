import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { endpoints, type ItaEnvironment } from './ita/endpoints.ts';
import { transport } from './ita/transport.ts';
import { open, seal } from '@erp4/kernel';

/**
 * OAuth2 authorization code grant with the ITA (ita-invoices-api.md §1). The business's
 * authorized person signs in at the ITA and consents; the access token lives about 10 minutes and
 * the refresh token 90 days, single use (it rotates on every refresh).
 */

export class ItaAuthError extends Error {}

export interface Settings {
  vat_number: string;
  software_number: string;
  environment: ItaEnvironment;
  client_id: string | null;
  client_secret_sealed: string | null;
  redirect_uri: string | null;
  enabled: boolean;
}

export async function settingsOf(c: PoolClient, companyId: string): Promise<Settings | null> {
  const r = await c.query<Settings>(
    'select vat_number, software_number, environment, client_id, client_secret_sealed, redirect_uri, enabled from regil.settings where company_id = $1',
    [companyId],
  );
  return r.rows[0] ?? null;
}

/** The URL the user opens to consent at the ITA; the state row protects the callback. */
export async function authorizeUrl(
  c: PoolClient,
  companyId: string,
  userId: string,
): Promise<string> {
  const s = await settingsOf(c, companyId);
  if (!s?.client_id || !s.redirect_uri)
    throw new ItaAuthError('set the ITA client id and redirect URI first');
  const state = randomBytes(24).toString('base64url');
  await c.query('insert into regil.oauth_state (state, company_id, user_id) values ($1,$2,$3)', [
    state,
    companyId,
    userId,
  ]);
  const u = new URL(endpoints(s.environment).authorize);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: s.client_id,
    redirect_uri: s.redirect_uri,
    scope: 'scope',
    state,
  }).toString();
  return u.toString();
}

const basic = (s: Settings) => {
  if (!s.client_id || !s.client_secret_sealed)
    throw new ItaAuthError('ITA client credentials are not set');
  return `Basic ${Buffer.from(`${s.client_id}:${open(s.client_secret_sealed)}`).toString('base64')}`;
};

async function saveTokens(
  c: PoolClient,
  companyId: string,
  userId: string,
  body: Record<string, unknown>,
  /** On refresh the 3-month limit counts from the sign-in, so the refresh expiry does not move. */
  isRefresh = false,
) {
  const at = String(body['access_token'] ?? '');
  const rt = String(body['refresh_token'] ?? '');
  if (!at || !rt) throw new ItaAuthError('the ITA did not return tokens');
  const now = Date.now();
  const accessExp = new Date(now + (Number(body['expires_in'] ?? 600) - 30) * 1000);
  const refreshExp = new Date(now + Number(body['refresh_token_expires_in'] ?? 7776000) * 1000);
  await c.query(
    `insert into regil.oauth_token (company_id, access_sealed, access_expires_at, refresh_sealed, refresh_expires_at, consented_by)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (company_id) do update set access_sealed = excluded.access_sealed, access_expires_at = excluded.access_expires_at,
       refresh_sealed = excluded.refresh_sealed,
       refresh_expires_at = case when $7 then least(regil.oauth_token.refresh_expires_at, excluded.refresh_expires_at) else excluded.refresh_expires_at end,
       consented_by = case when $7 then regil.oauth_token.consented_by else excluded.consented_by end,
       updated_at = now()`,
    [companyId, seal(at), accessExp, seal(rt), refreshExp, userId, isRefresh],
  );
}

/** Exchanges the code from the ITA callback for tokens. */
export async function completeConsent(
  c: PoolClient,
  row: { company_id: string; user_id: string },
  code: string,
): Promise<{ companyId: string }> {
  const s = await settingsOf(c, row.company_id);
  if (!s?.redirect_uri) throw new ItaAuthError('regulation pack is not configured');
  const res = await transport()({
    url: endpoints(s.environment).token,
    method: 'POST',
    headers: { authorization: basic(s) },
    form: { grant_type: 'authorization_code', code, redirect_uri: s.redirect_uri, scope: 'scope' },
  });
  if (res.status !== 200) throw new ItaAuthError(`the ITA refused the sign-in (${res.status})`);
  await saveTokens(c, row.company_id, row.user_id, res.body as Record<string, unknown>);
  return { companyId: row.company_id };
}

/** A valid access token, refreshing (and rotating) it when it has expired. */
export async function accessToken(c: PoolClient, companyId: string): Promise<string> {
  const t = await c.query<{
    access_sealed: string;
    access_expires_at: Date;
    refresh_sealed: string;
    refresh_expires_at: Date;
    consented_by: string;
  }>(
    'select access_sealed, access_expires_at, refresh_sealed, refresh_expires_at, consented_by from regil.oauth_token where company_id = $1 for update',
    [companyId],
  );
  const row = t.rows[0];
  if (!row) throw new ItaAuthError('connect to the ITA first (Settings → Israeli regulation)');
  if (row.access_expires_at.getTime() > Date.now()) return open(row.access_sealed);
  if (row.refresh_expires_at.getTime() <= Date.now())
    throw new ItaAuthError('the ITA connection expired (every 90 days); connect again');
  const s = await settingsOf(c, companyId);
  if (!s) throw new ItaAuthError('regulation pack is not configured');
  const res = await transport()({
    url: endpoints(s.environment).token,
    method: 'POST',
    headers: { authorization: basic(s) },
    // The documented refresh body carries the client credentials as form fields too (§1.3 step 4).
    form: {
      client_id: s.client_id ?? '',
      client_secret: s.client_secret_sealed ? open(s.client_secret_sealed) : '',
      grant_type: 'refresh_token',
      refresh_token: open(row.refresh_sealed),
      scope: 'scope',
    },
  });
  if (res.status === 0 || res.status >= 500)
    throw new ItaAuthError(
      `the ITA token service did not answer (${res.status}); try again shortly`,
    );
  if (res.status !== 200)
    throw new ItaAuthError(`the ITA refused the token refresh (${res.status}); connect again`);
  await saveTokens(c, companyId, row.consented_by, res.body as Record<string, unknown>, true);
  return String((res.body as Record<string, unknown>)['access_token']);
}
