import { createHmac } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { open } from '@erp4/kernel';
import { isPrivate } from '@erp4/ai';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

/**
 * Integrations run only through Engini (engini.ai): ERP4 has no integration or automation engine
 * of its own. This module delivers the signed webhooks that Engini automations create
 * (engini.ts): only to public https hosts (no redirects, no private networks), signed
 * (HMAC-SHA256), retried with growing gaps up to 10 times. People turn them on or off.
 */

export type Fetcher = (
  url: string,
  init: RequestInit,
) => Promise<{ status: number; text: () => Promise<string> }>;
/**
 * Every connection checks the address it actually connects to (not a lookup made earlier), so a
 * host that answers with a public address once and a private one later (DNS rebinding) is refused.
 * Redirects are never followed.
 */
const guardedLookup = (
  host: string,
  opts: { all?: boolean },
  cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void,
): void => {
  dnsLookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err, '');
    if (!addrs.length || addrs.some((a) => isPrivate(a.address)))
      return cb(new Error('private address'), '');
    if (opts.all) return cb(null, addrs);
    const first = addrs[0] as LookupAddress;
    return cb(null, first.address, first.family);
  });
};
export const guardedFetch: Fetcher = (url, init) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const local = process.env['ERP4_ALLOW_LOCAL_WEBHOOKS'] === '1';
    if (u.protocol !== 'https:') return reject(new Error('https only'));
    if (!local && isIP(host) && isPrivate(host)) return reject(new Error('private address'));
    const req = request(
      u,
      {
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        timeout: 10_000,
        ...(local ? {} : { lookup: guardedLookup as never }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 1_000_000) chunks.push(c);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, text: async () => body });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (init.body) req.write(String(init.body));
    req.end();
  });
let fetcher: Fetcher = guardedFetch;
/** Tests swap in a stand-in for the network. */
export const setIntegrationFetch = (f: Fetcher): void => {
  fetcher = f;
};

async function publicHost(url: string): Promise<boolean> {
  if (process.env['ERP4_ALLOW_LOCAL_WEBHOOKS'] === '1') return true;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const { lookup } = await import('node:dns/promises');
  const addrs = await lookup(host, { all: true }).catch(() => []);
  return addrs.length > 0 && addrs.every((a) => !isPrivate(a.address));
}

const sign = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** Personal and secret values never leave the system in a webhook (ID numbers, bank details, pay). */
const SENSITIVE =
  /(id_?number|teudat|passport|bank|iban|account_?(no|number)|branch|salary|wage|pay_?rate|password|secret|token|sealed|credentials?)/i;
export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        SENSITIVE.test(k) ? '(hidden)' : redact(x),
      ]),
    );
  return v;
}

const forbidden = (msg: string) => Object.assign(new Error(msg), { statusCode: 403 });
/** Integrations send company data outside: only the company's owner connects or changes them. */
async function assertOwner(
  c: { query: (sql: string, p: unknown[]) => Promise<{ rowCount: number | null }> },
  userId: string,
  companyId: string,
): Promise<void> {
  const r = await c.query(
    `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
      where ur.user_id = $1 and r.key = 'owner' and ur.company_id = $2 limit 1`,
    [userId, companyId],
  );
  if (!r.rowCount) throw forbidden('only the company owner manages integrations');
}

export function registerIntegrations(deps: Deps): void {
  // ---- Webhooks created by Engini automations ----
  defineCommand(deps, {
    name: 'intg.setWebhookEnabled',
    module: 'intg',
    summary: 'Turn a webhook on or off.',
    input: z.object({ companyId: z.uuid(), id: z.uuid(), enabled: z.boolean() }),
    operationKey: false,
    entity: 'intg.webhook',
    handle: async (c, x, by) => {
      await assertOwner(c, by, x.companyId);
      const r = await c.query(
        'update intg.webhook set enabled = $3 where id = $1 and company_id = $2',
        [x.id, x.companyId, x.enabled],
      );
      if (!r.rowCount) throw Object.assign(new Error('webhook not found'), { statusCode: 404 });
      return { id: x.id };
    },
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });
  defineQuery(deps, {
    name: 'intg.webhooks',
    module: 'intg',
    summary: 'Webhooks and their delivery counts (secrets are never returned).',
    path: '/v1/intg/webhooks',
    run: async (c, p) =>
      (
        await c.query(
          `select w.id, w.name, w.provider,
                  case when exists (select 1 from core.user_role ur join core.role r on r.id = ur.role_id
                                     where ur.user_id = core.current_principal_id() and r.key = 'owner' and ur.company_id = w.company_id)
                       then w.url else regexp_replace(w.url, '^(https://[^/]+).*$', '\\1/…') end as url,
                  w.scopes, w.enabled, w.created_at,
                  (select count(*) from intg.delivery d where d.webhook_id = w.id and d.status = 'delivered')::int as delivered,
                  (select count(*) from intg.delivery d where d.webhook_id = w.id and d.status = 'pending')::int as pending,
                  (select count(*) from intg.delivery d where d.webhook_id = w.id and d.status = 'failed')::int as failed
             from intg.webhook w where w.company_id = $1 order by w.created_at desc`,
          [p.companyId],
        )
      ).rows,
  });
}

/** One pass of the webhook worker: queue new events, then deliver what is due. Exported for tests. */
export async function integrationTick(
  deps: Pick<Deps, 'runtime'>,
): Promise<{ queued: number; sent: number }> {
  const { runtime } = deps;
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => {
    const c = await runtime.connect();
    try {
      await c.query('begin');
      await c.query('set local role erp4_app');
      const r = await c.query<T>(sql, params);
      await c.query('commit');
      return r.rows;
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  };
  const hooks = await q<{ id: string; company_id: string; scopes: string[]; since_seq: string }>(
    'select * from intg.active_webhooks()',
  );
  let queued = 0;
  if (!hooks.length) await q('select intg.advance(null)');
  else {
    const events = await q<{
      seq: string;
      company_id: string;
      command: string;
      entity: string | null;
      record_id: string | null;
      after: unknown;
      ts: string;
    }>('select * from intg.next_events(500)');
    for (const e of events)
      for (const h of hooks.filter(
        (x) =>
          x.company_id === e.company_id &&
          Number(e.seq) > Number(x.since_seq) &&
          (!x.scopes.length || (e.entity && x.scopes.includes(e.entity))),
      )) {
        await q('select intg.queue_delivery($1,$2,$3,$4)', [
          e.company_id,
          h.id,
          e.seq,
          JSON.stringify({
            id: Number(e.seq),
            event: e.command,
            entity: e.entity,
            recordId: e.record_id,
            data: redact(e.after),
            companyId: e.company_id,
            at: e.ts,
          }),
        ]);
        queued++;
      }
    const last = events.at(-1);
    if (last) await q('select intg.advance($1)', [last.seq]);
  }
  let sent = 0;
  for (const d of await q<{ id: string; payload: unknown; url: string; secret_sealed: string }>(
    'select * from intg.due_deliveries(50)',
  )) {
    const body = JSON.stringify(d.payload);
    let status = 0;
    let error: string | null = null;
    if (!(await publicHost(d.url))) error = 'the address is not a public host';
    else {
      const r = await fetcher(d.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-erp4-signature': sign(open(d.secret_sealed), body),
          'x-erp4-event': String((d.payload as { event?: string }).event ?? ''),
        },
        body,
      }).catch(() => ({ status: 0, text: async () => '' }));
      status = r.status;
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    }
    await q('select intg.mark_delivery($1,$2,$3,$4)', [d.id, !error, status, error]);
    if (!error) sent++;
  }
  return { queued, sent };
}

export function startIntegrationWorker(app: FastifyInstance, deps: Pick<Deps, 'runtime'>): void {
  if (process.env['ERP4_SCHEDULER'] === 'off' || process.env['VITEST']) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void integrationTick(deps)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, 15_000);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
