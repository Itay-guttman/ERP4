/**
 * A small OData v4 client for the Priority REST API (docs/research/priority-deep-dive.md).
 * Reads entity sets (forms) page by page with $select/$filter/$top/$skip, following
 * @odata.nextLink when the server sends one. Read-only: migration never writes to Priority.
 */
export interface PriorityAuth {
  kind: 'basic' | 'token';
  username?: string;
  secret: string;
}

export type Fetcher = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

let fetcher: Fetcher = async (url, init) => {
  const r = await fetch(url, { headers: init.headers, signal: AbortSignal.timeout(60_000) });
  return { status: r.status, json: () => r.json() as Promise<unknown> };
};
/** Tests and the local demo swap in a Priority stand-in. */
export const setFetcher = (f: Fetcher): void => {
  fetcher = f;
};

export class PriorityError extends Error {}

const authHeader = (a: PriorityAuth) =>
  // A personal access token is sent as the user name with the literal password "PAT" [VERIFY].
  `Basic ${Buffer.from(a.kind === 'token' ? `${a.secret}:PAT` : `${a.username ?? ''}:${a.secret}`).toString('base64')}`;

export function entityUrl(
  root: string,
  form: string,
  q: {
    select?: string[] | undefined;
    filter?: string | undefined;
    orderby?: string | undefined;
    top?: number;
    skip?: number;
    expand?: string;
  },
) {
  const base = root.endsWith('/') ? root : `${root}/`;
  const p = new URLSearchParams();
  if (q.select?.length) p.set('$select', q.select.join(','));
  if (q.filter) p.set('$filter', q.filter);
  if (q.expand) p.set('$expand', q.expand);
  if (q.orderby) p.set('$orderby', q.orderby);
  if (q.top !== undefined) p.set('$top', String(q.top));
  if (q.skip) p.set('$skip', String(q.skip));
  const qs = p.toString();
  return `${base}${encodeURIComponent(form)}${qs ? `?${qs}` : ''}`;
}

/** All rows of a form, in pages (default 500 rows), up to `limit`. */
export async function readAll(
  root: string,
  auth: PriorityAuth,
  form: string,
  opts: {
    select?: string[];
    filter?: string;
    orderby?: string;
    pageSize?: number;
    limit?: number;
  } = {},
): Promise<Record<string, unknown>[]> {
  // Priority caps a response at 2,000 rows without saying so and sends no next link (deep-dive
  // §2): page well below the cap with $top/$skip, sorted by the key so pages never overlap.
  const pageSize = Math.min(opts.pageSize ?? 1000, 1000);
  const limit = opts.limit ?? 50_000;
  const rows: Record<string, unknown>[] = [];
  let url: string | null = entityUrl(root, form, {
    select: opts.select,
    filter: opts.filter,
    orderby: opts.orderby,
    top: pageSize,
  });
  let skip = 0;
  let lastKey: string | null = null;
  const headers = { authorization: authHeader(auth), accept: 'application/json' };
  while (url && rows.length < limit) {
    const res = await fetcher(url, { headers });
    if (res.status === 401 || res.status === 403)
      throw new PriorityError('Priority refused the credentials');
    if (res.status === 404) throw new PriorityError(`Priority has no form ${form} at this address`);
    if (res.status !== 200) throw new PriorityError(`Priority answered ${res.status}`);
    const body = (await res.json()) as {
      value?: Record<string, unknown>[];
      '@odata.nextLink'?: string;
    };
    const page = body.value ?? [];
    rows.push(...page);
    // A page shorter than asked may still not be the last (the server can cap pages lower):
    // stop only on an empty page. A server that ignores $skip would repeat page one: refuse.
    const firstKey = opts.orderby ? String(page[0]?.[opts.orderby] ?? '') : '';
    if (opts.orderby && page.length && lastKey !== null && firstKey <= lastKey)
      throw new PriorityError(
        'Priority returned the same rows again (paging is not working); nothing was imported',
      );
    if (opts.orderby && page.length) lastKey = String(page[page.length - 1]?.[opts.orderby] ?? '');
    if (body['@odata.nextLink']) url = body['@odata.nextLink'];
    else if (page.length === 0) url = null;
    else {
      skip += page.length;
      url = entityUrl(root, form, {
        select: opts.select,
        filter: opts.filter,
        orderby: opts.orderby,
        top: pageSize,
        skip,
      });
    }
  }
  return rows.slice(0, limit);
}

/** Checks the address and credentials with a one-row read. */
export async function testConnection(
  root: string,
  auth: PriorityAuth,
  form = 'CUSTOMERS',
): Promise<{ ok: true }> {
  await readAll(root, auth, form, { pageSize: 1, limit: 1 });
  return { ok: true };
}
