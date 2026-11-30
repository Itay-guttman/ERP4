import { createHash } from 'node:crypto';
import { runAgentCommand } from './governance.ts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withSession, type CommandBus, type Principal } from '@erp4/kernel';
import { Catalog, companyParams, omitKey } from './catalog.ts';

/** Who is calling: a signed-in user, or an agent acting for one through an API token. */
export interface Actor {
  userId: string;
  companyIds: string[];
  /** Set for API-token callers (agents, scripts, MCP clients). */
  agent?: {
    tokenId: string;
    name: string;
    write: boolean;
    commands: string[] | null;
    /** 'approval': writes become approval tasks for a person (governance.ts). */
    writeMode?: 'direct' | 'approval';
    /** OAuth connections (AI clients) reach /mcp only. */
    audience?: 'api' | 'mcp';
    /** The OAuth connection this token belongs to (stays the same across refreshes). */
    grantId?: string | null;
  };
  /** Set when an automation acts for its owner: audited as the automation, on the owner's behalf. */
  automation?: { flowId: string };
}

export interface Deps {
  runtime: Pool;
  bus: CommandBus;
  actorOf: (req: FastifyRequest, reply: FastifyReply) => Promise<Actor | null>;
  catalog: Catalog;
  app: FastifyInstance;
}

export const inCompany = (ids: readonly string[], companyId: string): boolean =>
  ids.map((c) => c.toLowerCase()).includes(companyId.toLowerCase());

/** The bus principal for an actor: agents act on behalf of the user who issued the token. */
export function principalOf(actor: Actor): Principal {
  if (actor.automation)
    return { type: 'service', id: actor.automation.flowId, onBehalfOf: actor.userId };
  return actor.agent
    ? { type: 'agent', id: actor.agent.tokenId, onBehalfOf: actor.userId }
    : { type: 'user', id: actor.userId };
}

/** May this actor run this command? Users may; tokens need write scope and the allow-list. */
export function canRun(actor: Actor, command: string): boolean {
  if (!actor.agent) return true;
  if (command.startsWith('intg.')) return false; // people connect integrations
  if (command.startsWith('ai.')) return false; // agents bring their own model
  if (
    command === 'ui.addField' ||
    command === 'ui.renameField' ||
    command === 'ui.removeField' ||
    command === 'ui.restoreField' ||
    command === 'ui.setHidden' ||
    command === 'ui.setColumns' ||
    command === 'ui.setChildren' ||
    command === 'ui.setStatusOptions'
  )
    return false; // people shape screens
  if (command === 'doc.saveProfile') return false; // people set the company's documents
  if (command.startsWith('apps.')) return false; // people (owners) install apps
  // People decide approvals and the Spend settings; agents prepare, submit and post.
  // Approval rules decide who approves: owners only (the database enforces it too).
  if (
    command === 'spend.approve' ||
    command === 'spend.reject' ||
    command === 'spend.setSettings' ||
    command.startsWith('spend.approval_rule.')
  )
    return false;
  // The archive of the previous system is history: only tokens that name the command load it.
  if (command.startsWith('arch.'))
    return actor.agent.write && (actor.agent.commands ?? []).includes(command);
  // Opening a fiscal year changes which dates can be posted: only tokens that name it.
  if (command === 'ledger.openYear')
    return actor.agent.write && (actor.agent.commands ?? []).includes(command);
  if (!actor.agent.write) return false;
  return actor.agent.commands === null || actor.agent.commands.includes(command);
}

const byOf = (ctx: { principal: Principal }) => ctx.principal.onBehalfOf ?? ctx.principal.id;

/**
 * Registers a command once: on the bus (validated, authorized for the company, idempotent,
 * audited) and in the catalog (REST, OpenAPI, MCP).
 */
export function defineCommand<S extends z.ZodType<{ companyId: string }>, R extends object>(
  deps: Pick<Deps, 'bus' | 'catalog'>,
  spec: {
    name: string;
    module: string;
    summary: string;
    input: S;
    operationKey: boolean;
    entity: string;
    handle: (c: PoolClient, x: z.infer<S>, user: string) => Promise<R>;
    recordId: (r: R) => string;
    after?: (r: R, x: z.infer<S>) => unknown;
  },
): void {
  deps.bus.register({
    name: spec.name,
    input: spec.input,
    authorize: async (ctx, x) => inCompany(ctx.companyIds, x.companyId),
    handle: async (c, x, ctx) => {
      const r = await spec.handle(c, x, byOf(ctx));
      return {
        result: r,
        audit: {
          companyId: x.companyId,
          entity: spec.entity,
          recordId: spec.recordId(r),
          after: spec.after ? spec.after(r, x) : r,
        },
      };
    },
  });
  deps.catalog.addCommand({
    name: spec.name,
    module: spec.module,
    summary: spec.summary,
    input: spec.input,
    operationKey: spec.operationKey,
  });
}

/** Registers a read once: in the catalog and at its REST path (GET, company-scoped). */
export function defineQuery<P extends z.ZodObject<{ companyId: z.ZodUUID }>>(
  deps: Pick<Deps, 'catalog' | 'app' | 'runtime' | 'actorOf'>,
  spec: {
    name: string;
    module: string;
    summary: string;
    path: string;
    params?: P;
    run: (c: PoolClient, p: z.infer<P>) => Promise<unknown>;
  },
): void {
  const params = (spec.params ?? companyParams) as P;
  const entry = {
    name: spec.name,
    module: spec.module,
    summary: spec.summary,
    path: spec.path,
    params,
    run: spec.run as (
      c: PoolClient,
      p: Record<string, unknown> & { companyId: string },
    ) => Promise<unknown>,
  };
  deps.catalog.addQuery(entry);
  deps.app.get(spec.path, async (req, reply) => runQuery(deps, entry.name, req, reply));
}

export async function runQuery(
  deps: Pick<Deps, 'catalog' | 'runtime' | 'actorOf'>,
  name: string,
  req: FastifyRequest,
  reply: FastifyReply,
) {
  const actor = await deps.actorOf(req, reply);
  if (!actor) return reply;
  const q = deps.catalog.queries.get(name);
  if (!q) return reply.code(404).send({ error: 'unknown_query' });
  const p = q.params.parse(req.query) as Record<string, unknown> & { companyId: string };
  if (!inCompany(actor.companyIds, p.companyId))
    return reply.code(403).send({ error: 'forbidden' });
  return withSession(
    deps.runtime,
    { principalId: actor.userId, companyIds: actor.companyIds },
    (c) => q.run(c, p),
  );
}

/**
 * Document operation keys: short keys pass through; longer ones (up to the 200-character
 * Idempotency-Key) become a fixed 34-character hash, so every module's key limit is met and the
 * same key always maps to the same document.
 */
export const operationKeyOf = (key: string): string =>
  key.length <= 34 ? key : `h${createHash('sha256').update(key).digest('base64url').slice(0, 33)}`;

export const idem = (req: FastifyRequest): string => {
  const k = String(req.headers['idempotency-key'] ?? '');
  return k.length <= 200 ? k : '';
};

/** Runs a catalog command for an actor; shared by REST and MCP. */
export async function runCommand(
  deps: Pick<Deps, 'bus' | 'catalog'>,
  actor: Actor,
  name: string,
  body: Record<string, unknown>,
  key: string,
) {
  const spec = deps.catalog.commands.get(name);
  if (!spec) throw Object.assign(new Error(`unknown command ${name}`), { statusCode: 404 });
  if (!canRun(actor, name))
    throw Object.assign(new Error(`this token may not run ${name}`), { statusCode: 403 });
  if (spec.execute) return spec.execute(actor, body, key);
  const input = spec.operationKey ? { ...body, operationKey: operationKeyOf(key) } : body;
  return deps.bus.execute(
    name,
    input,
    { principal: principalOf(actor), companyIds: actor.companyIds },
    key,
  );
}

/** Generic endpoints: run any command, run any query, and describe everything. */
export function registerSurfaceRoutes(deps: Deps): void {
  const { app } = deps;
  app.post<{ Params: { name: string }; Body: Record<string, unknown> }>(
    '/v1/commands/:name',
    async (req, reply) => {
      const actor = await deps.actorOf(req, reply);
      if (!actor) return reply;
      if (!deps.catalog.commands.has(req.params.name))
        return reply.code(404).send({ error: 'unknown_command' });
      const key = idem(req);
      if (!key)
        return reply
          .code(400)
          .send({ error: 'Idempotency-Key header is required (max 200 chars)' });
      const r = await runAgentCommand(deps, actor, req.params.name, req.body ?? {}, key);
      return reply.code(r.replayed ? 200 : 201).send(r);
    },
  );
  app.get<{ Params: { name: string } }>('/v1/queries/:name', async (req, reply) =>
    runQuery(deps, req.params.name, req, reply),
  );
  app.get('/v1/catalog', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    return deps.catalog.describe();
  });
}

export { omitKey };
