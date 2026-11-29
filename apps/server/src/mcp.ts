import { runAgentCommand } from './governance.ts';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withSession } from '@erp4/kernel';
import { canRun, inCompany, omitKey, type Actor, type Deps } from './api-surface.ts';
import { challenge } from './oauth.ts';

/**
 * Built-in MCP server (spec 7.3). Claude Code, Codex, Cursor or ChatGPT connect over Streamable
 * HTTP at /mcp. Tools are generated from the catalog: every query is a read tool, and every command
 * the caller may run (users; tokens with write scope and the command allowed) is a write tool that
 * goes through the command bus (validated, idempotent, audited as the agent). Never exposed: SQL,
 * bulk export, roles, token management, schema changes.
 */

const json = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

/** Our own refusals are safe to show; database internals are not. */
const safeMessage = (err: unknown): string => {
  const e = err as { code?: string; message?: string; issues?: unknown };
  if (e.issues) return `invalid input: ${JSON.stringify(e.issues)}`;
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && e.code !== 'P0001')
    return 'the request failed';
  return e.message ?? 'the request failed';
};

const toolName = (name: string) => name.replace(/\./g, '_');

function buildServer(deps: Deps, actor: Actor): McpServer {
  const { runtime, catalog } = deps;
  const server = new McpServer({ name: 'erp4', version: '0.2.0' });
  // Database errors never reach the client verbatim.
  const session = <T>(fn: (c: PoolClient) => Promise<T>) =>
    withSession(runtime, { principalId: actor.userId, companyIds: actor.companyIds }, fn).catch(
      () => {
        throw new Error('the request failed');
      },
    );
  const company = z.uuid().describe("Company id (one of the caller's companies)");
  const guard = (id: string) => {
    if (!inCompany(actor.companyIds, id)) throw new Error('company not allowed for this caller');
  };

  server.registerTool(
    'list_companies',
    {
      description: 'Companies this caller can read, with codes and functional currency.',
      inputSchema: {},
    },
    async () =>
      json(
        (
          await session((c) =>
            c.query(
              'select id, code, name_he, name_en, country, functional_currency from core.company order by code',
            ),
          )
        ).rows,
      ),
  );
  server.registerTool(
    'list_entities',
    {
      description:
        'Customer-built tables and their columns (metadata), for building queries or screens.',
      inputSchema: {},
    },
    async () =>
      json(
        (
          await session((c) =>
            c.query(
              `select e.key, e.label_en, e.label_he, coalesce(json_agg(json_build_object('key', f.key, 'type', f.type)) filter (where f.id is not null), '[]') as fields
                 from meta.entity e left join meta.field f on f.entity_id = e.id and f.archived_at is null
                where e.archived_at is null group by e.id order by e.key`,
            ),
          )
        ).rows,
      ),
  );
  server.registerTool(
    'explain_entry',
    {
      description: 'A journal entry with its lines, source document and accounts, by entry number.',
      inputSchema: { companyId: company, entryNo: z.number().int().positive() },
    },
    async ({ companyId, entryNo }) => {
      guard(companyId);
      const r = await session(async (c) => {
        const e = await c.query(
          `select id, entry_no, to_char(accounting_date, 'YYYY-MM-DD') as accounting_date, source_module, source_doc_type, source_doc_id, memo, reversal_of_id
             from ledger.journal_entry where company_id = $1 and entry_no = $2`,
          [companyId, entryNo],
        );
        const entry = e.rows[0] as { id: string } | undefined;
        if (!entry) return null;
        const l = await c.query(
          `select l.line_no, a.code, a.name_en, l.debit_txn, l.credit_txn, l.txn_currency, l.rate, l.debit_func, l.credit_func, l.memo
             from ledger.journal_line l join ledger.account a on a.id = l.account_id where l.entry_id = $1 order by l.line_no`,
          [entry.id],
        );
        return { ...entry, lines: l.rows };
      });
      return json(r ?? { error: 'entry not found' });
    },
  );
  for (const q of catalog.queries.values()) {
    server.registerTool(
      toolName(q.name),
      {
        description: `${q.summary} (read)`,
        inputSchema: q.params.shape,
        annotations: { readOnlyHint: true },
      },
      async (input: Record<string, unknown>) => {
        const p = q.params.parse(input) as Record<string, unknown> & { companyId: string };
        guard(p.companyId);
        return json(await session((c) => q.run(c, p)));
      },
    );
  }
  for (const cmd of catalog.commands.values()) {
    if (!canRun(actor, cmd.name)) continue;
    const input = cmd.operationKey ? omitKey(cmd.input) : cmd.input;
    if (!(input instanceof z.ZodObject)) continue;
    server.registerTool(
      toolName(cmd.name),
      {
        description: `${cmd.summary} (write; audited; send a unique idempotencyKey per intended action and reuse it on retry)`,
        inputSchema: { ...input.shape, idempotencyKey: z.string().min(8).max(200) },
        annotations: { readOnlyHint: false, idempotentHint: true },
      },
      async (args: Record<string, unknown>) => {
        const { idempotencyKey, ...body } = args as { idempotencyKey: string } & Record<
          string,
          unknown
        >;
        try {
          return json(await runAgentCommand(deps, actor, cmd.name, body, idempotencyKey));
        } catch (err) {
          return { content: [{ type: 'text' as const, text: safeMessage(err) }], isError: true };
        }
      },
    );
  }
  server.registerTool(
    'describe_capabilities',
    {
      description:
        'Every command and query in ERP4 with JSON schemas, and what this caller may run.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      json({
        caller: {
          kind: actor.agent ? 'agent' : 'user',
          write: actor.agent ? actor.agent.write : true,
        },
        ...catalog.describe(),
      }),
  );
  return server;
}

export function registerMcp(deps: Deps, port: number): void {
  const { app, actorOf } = deps;
  app.post('/mcp', async (req, reply) => {
    // Without a valid token, the 401 tells the client where to log in (OAuth, RFC 9728).
    challenge(reply, Boolean(req.headers.authorization));
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    // Stateless: a fresh server and transport per request, scoped to this caller.
    const server = buildServer(deps, actor);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      // Dev header auth trusts 127.0.0.1, so refuse other Host values (DNS rebinding).
      // Token callers authenticate every request and may come from anywhere.
      enableDnsRebindingProtection: !actor.agent,
      allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
    return reply;
  });
  // Stateless server: no streams or sessions to open or close.
  app.get('/mcp', async (_req, reply) => reply.code(405).send({ error: 'method_not_allowed' }));
  app.delete('/mcp', async (_req, reply) => reply.code(405).send({ error: 'method_not_allowed' }));
}
