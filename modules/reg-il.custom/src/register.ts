import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { appendAudit, canonicalJson, seal, withSession } from '@erp4/kernel';
import {
  AllocationError,
  decideRefusal,
  requestAllocation,
  reverseCharge,
  type Who,
} from './allocation.ts';
import { ItaAuthError, authorizeUrl, completeConsent } from './oauth.ts';
import { buildUnifiedFile } from './unified/build.ts';
import { checkBillAllocation } from './billcheck.ts';
import { buildPcn874, Pcn874Error } from './pcn874.ts';
import { UnifiedFileError } from './unified/records.ts';
import { openingTrialBalance, parseUnified } from './unified/parse.ts';

/** The parts of the server this module uses (structural, so core never depends on us). */
interface Actor {
  userId: string;
  companyIds: string[];
  agent?: { tokenId: string; write: boolean; commands: string[] | null };
}
interface ServerDeps {
  runtime: Pool;
  /** False when the ERP4 Custom license does not cover this module (ADR-0010). */
  writable?: () => boolean;
  actorOf: (req: FastifyRequest, reply: FastifyReply) => Promise<Actor | null>;
  catalog: {
    addCommand: (e: {
      name: string;
      module: string;
      summary: string;
      input: z.ZodType;
      operationKey: boolean;
      execute: (
        actor: unknown,
        body: Record<string, unknown>,
        key: string,
      ) => Promise<{ replayed: boolean }>;
    }) => void;
    addQuery: (e: {
      name: string;
      module: string;
      summary: string;
      path: string;
      params: z.ZodObject;
      run: (c: PoolClient, p: Record<string, unknown> & { companyId: string }) => Promise<unknown>;
    }) => void;
  };
}

const MODULE = 'reg-il';
const lower = (ids: string[]) => ids.map((x) => x.toLowerCase());
const fail = (status: number, message: string) =>
  Object.assign(new Error(message), { statusCode: status });
const who = (a: Actor): Who =>
  a.agent
    ? {
        userId: a.userId,
        companyIds: a.companyIds,
        principalType: 'agent',
        principalId: a.agent.tokenId,
      }
    : { userId: a.userId, companyIds: a.companyIds, principalType: 'user', principalId: a.userId };
const scoped = (a: Actor, companyId: string) => {
  if (!lower(a.companyIds).includes(companyId.toLowerCase())) throw fail(403, 'forbidden');
};
const mapErr = (err: unknown) => {
  if (err instanceof AllocationError || err instanceof ItaAuthError) throw fail(422, err.message);
  throw err;
};

const configureInput = z.object({
  companyId: z.uuid(),
  vatNumber: z.string().regex(/^\d{9}$/, '9-digit dealer number'),
  softwareNumber: z.string().regex(/^\d{1,9}$/),
  environment: z.enum(['sandbox', 'production']).default('sandbox'),
  clientId: z.string().min(1).max(200).optional(),
  clientSecret: z.string().min(1).max(500).optional(),
  redirectUri: z.url().optional(),
  enabled: z.boolean().default(false),
});
const requestInput = z.object({
  companyId: z.uuid(),
  invoiceId: z.uuid(),
  force: z.boolean().default(false),
});
const decideInput = z.object({
  companyId: z.uuid(),
  invoiceId: z.uuid(),
  decision: z.enum(['cancel', 'continue', 'hearing', 'reverse_charge']),
});

/** Server wiring for the regulation pack (ADR-0009). */
export async function register(app: FastifyInstance, deps: ServerDeps): Promise<void> {
  const { runtime, catalog } = deps;

  catalog.addCommand({
    name: 'regil.configure',
    module: MODULE,
    summary:
      'Set up the Israeli regulation pack: dealer number, software number, ITA environment and app credentials (people only).',
    input: configureInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      if (a.agent) throw fail(403, 'only people configure the regulation pack');
      const x = configureInput.parse(body);
      scoped(a, x.companyId);
      await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, async (c) => {
        await c.query(
          `insert into regil.settings (company_id, vat_number, software_number, environment, client_id, client_secret_sealed, redirect_uri, enabled, enabled_on, updated_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8, case when $8 then current_date end, $9)
           on conflict (company_id) do update set vat_number = excluded.vat_number, software_number = excluded.software_number,
             environment = excluded.environment, client_id = coalesce(excluded.client_id, regil.settings.client_id),
             client_secret_sealed = coalesce(excluded.client_secret_sealed, regil.settings.client_secret_sealed),
             redirect_uri = coalesce(excluded.redirect_uri, regil.settings.redirect_uri), enabled = excluded.enabled,
             enabled_on = case when excluded.enabled then coalesce(regil.settings.enabled_on, current_date) end,
             updated_by = excluded.updated_by, updated_at = now()`,
          [
            x.companyId,
            x.vatNumber,
            x.softwareNumber,
            x.environment,
            x.clientId ?? null,
            x.clientSecret ? seal(x.clientSecret) : null,
            x.redirectUri ?? null,
            x.enabled,
            a.userId,
          ],
        );
        const after = { ...x, clientSecret: x.clientSecret ? '(set)' : undefined };
        await appendAudit(c, {
          principalType: 'user',
          principalId: a.userId,
          companyId: x.companyId,
          command: 'regil.configure',
          entity: 'regil.settings',
          recordId: x.companyId,
          payloadHash: createHash('sha256').update(canonicalJson(after)).digest('hex'),
          after,
          correlationId: randomUUID(),
        });
      });
      return { replayed: false, result: { configured: true } };
    },
  });

  catalog.addCommand({
    name: 'regil.requestAllocation',
    module: MODULE,
    summary:
      'Request the ITA allocation number of an invoice (force: on request, or to re-request after a hearing).',
    input: requestInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      const x = requestInput.parse(body);
      scoped(a, x.companyId);
      if (x.force && a.agent) throw fail(403, 'only a person may force or re-request a number');
      const result = await requestAllocation(
        runtime,
        who(a),
        x.companyId,
        x.invoiceId,
        x.force,
      ).catch(mapErr);
      return { replayed: false, result };
    },
  });

  const checkInput = z.object({ companyId: z.uuid(), billId: z.uuid() });
  catalog.addCommand({
    name: 'regil.checkBillAllocation',
    module: MODULE,
    summary:
      "Check a vendor bill's allocation number with the ITA: it must exist, name this vendor and company, and match the amounts.",
    input: checkInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      const x = checkInput.parse(body);
      scoped(a, x.companyId);
      const result = await checkBillAllocation(runtime, who(a), x.companyId, x.billId).catch(
        mapErr,
      );
      return { replayed: false, result };
    },
  });

  catalog.addCommand({
    name: 'regil.decideRefusal',
    module: MODULE,
    summary:
      'After an ITA refusal, report the choice: cancel, continue without a number, reverse charge (credit note + zero-rated invoice with a special number), or ask for a hearing.',
    input: decideInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      const x = decideInput.parse(body);
      scoped(a, x.companyId);
      if (a.agent) throw fail(403, "the response to a refusal is the user's own choice");
      const result = await (
        x.decision === 'reverse_charge'
          ? reverseCharge(runtime, who(a), x.companyId, x.invoiceId)
          : decideRefusal(runtime, who(a), x.companyId, x.invoiceId, x.decision)
      ).catch(mapErr);
      return { replayed: false, result };
    },
  });

  const query = (
    name: string,
    summary: string,
    path: string,
    run: (c: PoolClient, companyId: string) => Promise<unknown>,
  ) => {
    const params = z.object({ companyId: z.uuid() });
    catalog.addQuery({
      name,
      module: MODULE,
      summary,
      path,
      params,
      run: (c, p) => run(c, p.companyId),
    });
    app.get(path, async (req, reply) => {
      const a = await deps.actorOf(req, reply);
      if (!a) return reply;
      const p = params.parse(req.query);
      scoped(a, p.companyId);
      return withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
        run(c, p.companyId),
      );
    });
  };
  query(
    'regil.allocations',
    'Allocation numbers by invoice, with status (latest 500).',
    '/v1/reg-il/allocations',
    async (c, companyId) =>
      (
        await c.query(
          `select a.invoice_id, i.doc_no, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, i.total, a.status, a.decision,
                a.printed_number, a.confirmation_number, a.error_code, a.error, a.attempts, a.updated_at
           from regil.allocation a join ar.invoice i on i.id = a.invoice_id
          where a.company_id = $1 order by a.updated_at desc limit 500`,
          [companyId],
        )
      ).rows,
  );
  query(
    'regil.settings',
    'Regulation pack settings and ITA connection state (no secrets).',
    '/v1/reg-il/settings',
    async (c, companyId) => {
      const s = await c.query(
        `select s.vat_number, s.software_number, s.environment, s.client_id, (s.client_secret_sealed is not null) as has_client_secret,
              s.redirect_uri, s.enabled, s.enabled_on, t.refresh_expires_at as connected_until
         from regil.settings s left join regil.oauth_token t on t.company_id = s.company_id where s.company_id = $1`,
        [companyId],
      );
      return s.rows[0] ?? null;
    },
  );

  app.get('/v1/reg-il/status', async () => ({
    module: MODULE,
    features: ['allocation', 'unified-file', 'pcn874'],
  }));

  // PCN874 (VAT detailed report): header and warnings as JSON, the file as text.
  const periodQ = z.object({ companyId: z.uuid(), period: z.string().regex(/^\d{6}$/) });
  const pcn = async (
    req: Parameters<ServerDeps['actorOf']>[0],
    reply: Parameters<ServerDeps['actorOf']>[1],
  ) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    const p = periodQ.parse(req.query);
    scoped(a, p.companyId);
    return withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
      buildPcn874(c, p.companyId, p.period),
    ).catch((err: unknown) => {
      if (err instanceof Pcn874Error) throw fail(422, err.message);
      throw err;
    });
  };
  app.get('/v1/reg-il/pcn874', async (req, reply) => {
    const f = await pcn(req, reply);
    if (!f) return reply;
    return { header: f.header, warnings: f.warnings };
  });
  app.get('/v1/reg-il/pcn874.txt', async (req, reply) => {
    const f = await pcn(req, reply);
    if (!f) return reply;
    return reply
      .type('text/plain; charset=us-ascii')
      .header('content-disposition', 'attachment; filename="PCN874.TXT"')
      .send(f.text);
  });

  // Unified file 1.31: summary as a query, the files as a ZIP download (OPENFRMT folder inside).
  const range = z.object({ companyId: z.uuid(), from: z.iso.date(), to: z.iso.date() });
  const build = async (
    req: Parameters<ServerDeps['actorOf']>[0],
    reply: Parameters<ServerDeps['actorOf']>[1],
  ) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    const p = range.parse(req.query);
    scoped(a, p.companyId);
    if (p.from > p.to) throw fail(400, 'from is after to');
    return withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
      buildUnifiedFile(c, p.companyId, { from: p.from, to: p.to }),
    ).catch((err: unknown) => {
      if (err instanceof UnifiedFileError) throw fail(422, err.message);
      throw err;
    });
  };
  /**
   * Reading another system's unified file (Priority's BKMVDATA.TXT) for migration: customers,
   * vendors, items, the opening trial balance and the documents, as rows the migration import
   * loads (each keeps its key in the previous system). Nothing is written here.
   */
  app.post('/v1/reg-il/unified-file/read', { bodyLimit: 160 * 1024 * 1024 }, async (req, reply) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return reply;
    const x = z
      .object({
        companyId: z.uuid(),
        bkmvdata: z
          .string()
          .min(1)
          .max(150 * 1024 * 1024),
      })
      .parse(req.body);
    scoped(a, x.companyId);
    const f = parseUnified(Buffer.from(x.bkmvdata, 'base64'));
    if (!f.counts['B110'] && !f.counts['M100'] && !f.counts['C100'])
      throw fail(
        422,
        'this does not look like a BKMVDATA.TXT file (no B110, M100 or C100 records)',
      );
    const party = (role: 'customer' | 'vendor') =>
      f.accounts
        .filter((x) => x.role === role)
        .map((x) => ({
          key: x.key,
          name: x.name,
          vatId: x.vatId ?? '',
          city: x.city,
          street: x.street,
        }));
    return {
      vatId: f.vatId,
      counts: f.counts,
      warnings: f.warnings.slice(0, 20),
      customers: party('customer'),
      vendors: party('vendor'),
      items: f.items.map((i) => ({
        sku: i.sku,
        name: i.name,
        uom: i.uom,
        opening: i.opening,
        cost: i.cost ?? '',
      })),
      accounts: f.accounts.map((x) => ({
        key: x.key,
        name: x.name,
        trialCode: x.trialCode,
        trialName: x.trialName,
        role: x.role,
        vatId: x.vatId ?? '',
        city: x.city,
        street: x.street,
      })),
      trialBalance: openingTrialBalance(f),
      // Balances at the end of the file's period (opening balance + debits − credits): the
      // opening balances in ERP4 for the day after the cutoff.
      closing: f.accounts.map((x) => ({
        key: x.key,
        name: x.name,
        role: x.role,
        trialCode: x.trialCode,
        balance: new Decimal(x.opening).plus(x.debits).minus(x.credits).toFixed(2),
      })),
      documents: f.documents.length,
      entries: f.entries.length,
      // For the archive (arch.importDocuments / arch.importJournal), as the previous system wrote them.
      archive: {
        documents: f.documents.map((d) => ({
          type: d.type,
          number: d.number,
          date: d.date,
          partyKey: d.customerKey || null,
          partyName: d.customerName || null,
          vatId: d.vatId,
          currency: d.currency,
          amountBeforeVat: d.amountBeforeVat,
          vat: d.vat,
          total: d.total,
          lines: d.lines.map((l) => ({
            item: l.item || null,
            description: l.description || null,
            qty: l.qty,
            price: l.price,
            total: l.total,
          })),
        })),
        journal: f.entries.map((e) => ({
          entry: e.entry,
          line: e.line,
          date: e.date,
          valueDate: e.valueDate,
          account: e.account,
          side: e.side,
          amount: e.amount,
          currency: e.currency,
          foreignAmount: e.foreignAmount,
          reference: e.reference || null,
          details: e.details || null,
        })),
      },
    };
  });
  app.get('/v1/reg-il/unified-file', async (req, reply) => {
    const f = await build(req, reply);
    if (!f) return reply;
    return {
      path: f.path,
      counts: f.counts,
      bytes: { ini: f.ini.length, bkmvdata: f.bkmvdata.length },
    };
  });
  app.get('/v1/reg-il/unified-file.zip', async (req, reply) => {
    const f = await build(req, reply);
    if (!f) return reply;
    return reply
      .type('application/zip')
      .header(
        'content-disposition',
        `attachment; filename="OPENFRMT-${f.path.split('\\').slice(1).join('-')}.zip"`,
      )
      .send(f.zip);
  });

  app.get<{ Querystring: { companyId?: string } }>('/v1/reg-il/oauth/start', async (req, reply) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return reply;
    if (a.agent)
      return reply.code(403).send({ error: 'forbidden', message: 'a person connects to the ITA' });
    const companyId = z.uuid().parse(req.query.companyId);
    scoped(a, companyId);
    const url = await withSession(
      runtime,
      { principalId: a.userId, companyIds: a.companyIds },
      (c) => authorizeUrl(c, companyId, a.userId),
    ).catch(mapErr);
    return { url };
  });

  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/v1/reg-il/oauth/callback',
    async (req, reply) => {
      const code = String(req.query.code ?? '');
      const state = String(req.query.state ?? '');
      if (!code || !state) return reply.code(400).send({ error: 'bad_request' });
      const c = await runtime.connect();
      let row: { company_id: string; user_id: string } | undefined;
      try {
        await c.query('begin');
        await c.query('set local role erp4_app');
        row = (
          await c.query<{ company_id: string; user_id: string }>(
            'select * from regil.consume_oauth_state($1)',
            [state],
          )
        ).rows[0];
        await c.query('commit');
      } catch (err) {
        await c.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
      if (!row)
        return reply
          .code(400)
          .type('text/html')
          .send('<p>The sign-in link expired. Start again from ERP4.</p>');
      const r = row;
      await withSession(runtime, { principalId: r.user_id, companyIds: [r.company_id] }, (cc) =>
        completeConsent(cc, r, code),
      ).catch(mapErr);
      return reply
        .type('text/html')
        .send('<p>Connected to the Israel Tax Authority. You can close this tab.</p>');
    },
  );

  startSender(app, runtime, deps.writable ?? (() => true));
}

/**
 * Background sender: once a minute, request numbers for new invoices of enabled companies, as a
 * service acting for the invoice's creator. One server at a time (advisory lock).
 */
function startSender(app: FastifyInstance, runtime: Pool, writable: () => boolean): void {
  if (process.env['ERP4_SCHEDULER'] === 'off' || process.env['VITEST']) return;
  let running = false;
  const tick = async () => {
    if (running || !writable()) return; // ticks never overlap; a lapsed license stops sending
    running = true;
    try {
      await sendDue();
    } finally {
      running = false;
    }
  };
  const sendDue = async () => {
    const c = await runtime.connect();
    let due: { company_id: string; invoice_id: string; created_by: string }[] = [];
    try {
      await c.query('begin');
      await c.query('set local role erp4_app');
      const lock = await c.query<{ ok: boolean }>('select pg_try_advisory_xact_lock(727276) as ok');
      if (lock.rows[0]?.ok)
        due = (await c.query<(typeof due)[number]>('select * from regil.pending_invoices()')).rows;
      await c.query('commit');
    } catch {
      await c.query('rollback').catch(() => undefined);
    } finally {
      c.release();
    }
    for (const d of due) {
      await requestAllocation(
        runtime,
        {
          userId: d.created_by,
          companyIds: [d.company_id],
          principalType: 'service',
          principalId: d.created_by,
        },
        d.company_id,
        d.invoice_id,
      ).catch(() => undefined);
    }
  };
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
