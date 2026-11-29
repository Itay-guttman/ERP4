import { createPrivateKey, sign as cryptoSign, constants } from 'node:crypto';

/**
 * A read-only NetSuite client for migration (spec 6.x, docs/research/netsuite.md):
 * OAuth 2.0 client credentials (machine to machine: a JWT signed with the integration's
 * certificate key, no user password), then SuiteQL over REST. Rows are read in id order with
 * keyset paging (`where id > last`), which avoids the 100,000-row ceiling of offset paging.
 * Endpoints and parameters are from Oracle's REST web services docs [VERIFY in a sandbox].
 */

export interface NetSuiteAuth {
  accountId: string;
  clientId: string;
  certificateId: string;
  algorithm: 'PS256' | 'ES256';
  privateKeyPem: string;
}

export type Fetcher = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

let fetcher: Fetcher = async (url, init) => {
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  return { status: r.status, json: () => r.json() as Promise<unknown> };
};
/** Tests and the local demo swap in a NetSuite stand-in. */
export const setFetcher = (f: Fetcher): void => {
  fetcher = f;
};

export class NetSuiteError extends Error {}

/** `1234567_SB1` → `1234567-sb1`: the account's host name. */
export const accountHost = (accountId: string) =>
  `${accountId.toLowerCase().replace(/_/g, '-')}.suitetalk.api.netsuite.com`;

const b64u = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/** The signed client assertion (valid 5 minutes; NetSuite allows up to 60). */
export function clientAssertion(a: NetSuiteAuth, tokenUrl: string, now = Date.now()): string {
  const header = { alg: a.algorithm, typ: 'JWT', kid: a.certificateId };
  const iat = Math.floor(now / 1000);
  const payload = {
    iss: a.clientId,
    scope: ['rest_webservices'],
    aud: tokenUrl,
    iat,
    exp: iat + 300,
  };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const key = createPrivateKey(a.privateKeyPem);
  const sig =
    a.algorithm === 'PS256'
      ? cryptoSign('sha256', Buffer.from(input), {
          key,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: 32,
        })
      : cryptoSign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64u(sig)}`;
}

export async function accessToken(a: NetSuiteAuth): Promise<string> {
  const url = `https://${accountHost(a.accountId)}/services/rest/auth/oauth2/v1/token`;
  let assertion: string;
  try {
    assertion = clientAssertion(a, url);
  } catch {
    throw new NetSuiteError('the private key could not sign (check the key and algorithm)');
  }
  const res = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    }).toString(),
  }).catch(() => {
    throw new NetSuiteError('could not reach NetSuite');
  });
  if (res.status === 400 || res.status === 401)
    throw new NetSuiteError(
      'NetSuite refused the credentials (check the client ID, certificate ID and key)',
    );
  if (res.status !== 200) throw new NetSuiteError(`NetSuite token service answered ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { access_token?: string };
  if (!body.access_token) throw new NetSuiteError('NetSuite did not return a token');
  return body.access_token;
}

/** One page of a SuiteQL query. */
export async function suiteql(
  a: NetSuiteAuth,
  token: string,
  q: string,
  limit = 1000,
): Promise<{ items: Record<string, unknown>[]; hasMore: boolean }> {
  const url = `https://${accountHost(a.accountId)}/services/rest/query/v1/suiteql?limit=${limit}&offset=0`;
  const res = await fetcher(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      prefer: 'transient',
    },
    body: JSON.stringify({ q }),
  }).catch(() => {
    throw new NetSuiteError('could not reach NetSuite');
  });
  if (res.status === 401 || res.status === 403)
    throw new NetSuiteError('NetSuite refused the query (check the role’s permissions)');
  if (res.status === 429) throw new NetSuiteError('NetSuite is rate limiting; try again shortly');
  if (res.status !== 200) throw new NetSuiteError(`NetSuite answered ${res.status} to a query`);
  const body = (await res.json().catch(() => ({}))) as {
    items?: Record<string, unknown>[];
    hasMore?: boolean;
  };
  return {
    // Each row carries a `links` array we do not need.
    items: (body.items ?? []).map((r) =>
      Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'links')),
    ),
    hasMore: Boolean(body.hasMore),
  };
}

/**
 * All rows of a query template whose WHERE takes the last id (`{after}`) and orders by id:
 * pages until an empty or short page, with a check that ids always increase.
 */
export async function readAll(
  a: NetSuiteAuth,
  template: (after: number) => string,
  opts: { limit?: number; pageSize?: number } = {},
): Promise<Record<string, unknown>[]> {
  const limit = opts.limit ?? 50_000;
  const pageSize = Math.min(opts.pageSize ?? 1000, 1000);
  const token = await accessToken(a);
  const out: Record<string, unknown>[] = [];
  let after = 0;
  while (out.length < limit) {
    const page = await suiteql(a, token, template(after), pageSize);
    if (!page.items.length) break;
    for (const r of page.items) {
      const id = Number(r['id']);
      if (!Number.isFinite(id) || id <= after)
        throw new NetSuiteError('NetSuite returned rows out of order; the read was stopped');
      after = id;
      out.push(r);
    }
    if (page.items.length < pageSize) break;
  }
  return out.slice(0, limit);
}

/** Proves the credentials and role with the smallest query. */
export async function testConnection(a: NetSuiteAuth): Promise<void> {
  const token = await accessToken(a);
  await suiteql(a, token, 'SELECT id FROM subsidiary WHERE ROWNUM <= 1', 1);
}
