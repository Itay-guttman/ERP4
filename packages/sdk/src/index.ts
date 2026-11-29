/**
 * ERP4 SDK: the whole ERP from code. Every read (query) and write (command) in the catalog, with
 * the same rules as the app: company scoping, validation, idempotency, audit and, for agent tokens,
 * the approval queue. Works in Node 18+, Deno, Bun and browsers (fetch).
 *
 *   import { ERP4 } from '@erp4/sdk';
 *   const erp = new ERP4({ baseUrl: 'https://erp.acme.com', token: process.env.ERP4_TOKEN });
 *   const [company] = await erp.companies();
 *   const customers = await erp.list('ar.customer', { companyId: company.id });
 *   const so = await erp.run('sales.createSO', { companyId: company.id, customerId, lines });
 */

export interface ERP4Options {
  /** Where ERP4 runs, e.g. https://erp.acme.com (ERP4_URL). */
  baseUrl?: string;
  /** An agent token from Settings → Developers (erp4_…) (ERP4_TOKEN). */
  token?: string;
  /** The company to act in by default (ERP4_COMPANY). */
  companyId?: string;
  fetch?: typeof fetch;
}

export interface CatalogCommand {
  name: string;
  module: string;
  summary: string;
  operationKey: boolean;
  input: unknown;
}
export interface CatalogQuery {
  name: string;
  module: string;
  summary: string;
  path: string;
  params: unknown;
}
export interface Catalog {
  commands: CatalogCommand[];
  queries: CatalogQuery[];
}

/** Every refusal from ERP4: the status, ERP4's code and its message. */
export class ERP4Error extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = 'ERP4Error';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const env = (k: string): string | undefined =>
  typeof process !== 'undefined' ? process.env?.[k] : undefined;
const uuid = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export class ERP4 {
  readonly baseUrl: string;
  readonly companyId: string | undefined;
  private readonly token: string | undefined;
  private readonly doFetch: typeof fetch;
  private catalogCache: Catalog | undefined;

  constructor(opts: ERP4Options = {}) {
    this.baseUrl = (opts.baseUrl ?? env('ERP4_URL') ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.token = opts.token ?? env('ERP4_TOKEN');
    this.companyId = opts.companyId ?? env('ERP4_COMPANY');
    this.doFetch = opts.fetch ?? fetch;
  }

  /** One HTTP call; ERP4's error envelope becomes an ERP4Error. */
  async request<T>(
    method: string,
    path: string,
    opts: {
      query?: Record<string, string | undefined>;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {}))
      if (v !== undefined) url.searchParams.set(k, v);
    const r = await this.doFetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await r.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* HTML (printed documents) or plain text */
    }
    if (!r.ok) {
      const b = (body ?? {}) as {
        error?: string;
        message?: string;
        issues?: { message: string }[];
      };
      const msg =
        b.issues?.map((i) => i.message).join('; ') ?? b.message ?? b.error ?? r.statusText;
      throw new ERP4Error(r.status, b.error ?? 'error', msg, body);
    }
    return body as T;
  }

  private company(companyId?: string): string {
    const id = companyId ?? this.companyId;
    if (!id) throw new ERP4Error(400, 'company_required', 'pass companyId (or ERP4_COMPANY)', null);
    return id;
  }

  /** Who the token acts as, and what it may do. */
  me(): Promise<{ userId: string; companyIds: string[]; kind: 'agent' | 'user'; token?: unknown }> {
    return this.request('GET', '/v1/me');
  }

  /** Every query and command, with JSON schemas (cached). */
  async catalog(refresh = false): Promise<Catalog> {
    if (!this.catalogCache || refresh)
      this.catalogCache = await this.request<Catalog>('GET', '/v1/catalog');
    return this.catalogCache;
  }

  /** The companies the token reaches. */
  async companies(): Promise<
    { id: string; code: string; name_he: string; name_en: string; functional_currency: string }[]
  > {
    const companyId = this.companyId ?? (await this.me()).companyIds[0];
    if (!companyId) return [];
    return this.request('GET', '/v1/core/companies', { query: { companyId } });
  }

  /** A query by name (from the catalog), e.g. query('ledger.trialBalance', { asOf: '2026-12-31' }). */
  async query<T = unknown>(
    name: string,
    params: Record<string, string | number | undefined> = {},
  ): Promise<T> {
    const q = (await this.catalog()).queries.find((x) => x.name === name);
    if (!q) throw new ERP4Error(404, 'unknown_query', `no query ${name}`, null);
    const query: Record<string, string | undefined> = {
      companyId: this.company(params['companyId'] as string | undefined),
    };
    for (const [k, v] of Object.entries(params))
      if (v !== undefined && k !== 'companyId') query[k] = String(v);
    return this.request<T>('GET', q.path, { query });
  }

  /** The rows of a screen (form or module entity), e.g. list('ar.customer'). */
  async list<T = Record<string, unknown>>(
    screen: string,
    opts: {
      companyId?: string;
      q?: string;
      parentField?: string;
      parentId?: string;
      all?: boolean;
    } = {},
  ): Promise<T[]> {
    const query = {
      companyId: this.company(opts.companyId),
      q: opts.q,
      parentField: opts.parentField,
      parentId: opts.parentId,
      all: opts.all ? '1' : undefined,
    };
    try {
      return await this.request<T[]>('GET', `/v1/f/${encodeURIComponent(screen)}`, { query });
    } catch (e) {
      if (!(e instanceof ERP4Error) || e.status !== 404) throw e;
      return this.request<T[]>('GET', `/v1/e/${encodeURIComponent(screen)}`, { query });
    }
  }

  /**
   * A command, e.g. run('ar.createCustomer', { code: 'C1', nameHe: 'לקוח', nameEn: 'Customer', currency: 'ILS' }).
   * Send the same idempotencyKey to retry safely; one is generated when left out.
   * A token in approval mode gets `result.approvalTask` instead: a person approves it in ERP4.
   */
  run<T = unknown>(
    command: string,
    input: Record<string, unknown>,
    opts: { companyId?: string; idempotencyKey?: string } = {},
  ): Promise<{ result: T; auditId?: string; replayed?: boolean }> {
    return this.request('POST', `/v1/commands/${encodeURIComponent(command)}`, {
      body: {
        companyId: this.company(opts.companyId ?? (input['companyId'] as string | undefined)),
        ...input,
      },
      headers: { 'idempotency-key': opts.idempotencyKey ?? uuid() },
    });
  }

  /** A printed document as HTML (tax invoice, receipt, quote...). */
  print(
    form: string,
    id: string,
    opts: { companyId?: string; variant?: string } = {},
  ): Promise<string> {
    return this.request<string>(
      'GET',
      `/v1/print/${encodeURIComponent(form)}/${encodeURIComponent(id)}`,
      {
        query: { companyId: this.company(opts.companyId), variant: opts.variant },
        headers: { 'x-erp4-csrf': '1', accept: 'text/html' },
      },
    );
  }
}

export default ERP4;
