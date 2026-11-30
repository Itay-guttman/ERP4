import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import {
  CommandBus,
  CommandDeniedError,
  CommandValidationError,
  IdempotencyConflictError,
  withSession,
} from '@erp4/kernel';
import {
  applyChangeset,
  approveChangeset,
  ChangesetStateError,
  dryRunChangeset,
  listRows,
  loadEntityDef,
  proposeChangeset,
  registerDataCommands,
  rollbackChangeset,
  UnknownEntityError,
  BadRequestError,
} from '@erp4/metadata';
import { ZodError } from 'zod';
import { ArError } from '@erp4/ar';
import { ApError } from '@erp4/ap';
import { BankError } from '@erp4/bank';
import { PostingError } from '@erp4/ledger';
import { InventoryError } from '@erp4/inventory';
import { PurchasingError } from '@erp4/purchasing';
import { SpendError } from '@erp4/spend';
import { SalesError } from '@erp4/sales';
import { AssetsError, ImportsError, ManufacturingError } from '@erp4/foundations';
import { CustomValueError, EntityNotFound } from '@erp4/entities';
import { buildOpenApi } from './openapi.ts';
import { registerFinance } from './finance-routes.ts';
import { Catalog } from './catalog.ts';
import {
  canRun,
  principalOf,
  registerSurfaceRoutes,
  type Actor,
  type Deps,
} from './api-surface.ts';
import { registerAgentAccess, resolveToken } from './agent-access.ts';
import { registerApps } from './apps.ts';
import { registerDemo } from './demo.ts';
import { registerFoundations } from './modules-routes.ts';
import { registerMigration } from './migration.ts';
import { registerOpening } from './opening-routes.ts';
import { registerOperations } from './operations-routes.ts';
import { registerCustomModules } from './custom-modules.ts';
import { registerMcp } from './mcp.ts';
import { registerAi } from './ai-routes.ts';
import { registerSpend } from './spend-routes.ts';
import { registerGovernance } from './governance.ts';
import { registerIntegrations, startIntegrationWorker } from './integrations.ts';
import { registerNotifications } from './notifications.ts';
import { registerForms } from './forms.ts';
import { ContractError, registerContracts } from './contracts.ts';
import { registerExcelMigration } from './migration-excel.ts';
import { registerDocuments } from './documents.ts';
import { AuthBusy, registerAuth, sessionActor } from './auth.ts';
import { registerOAuth } from './oauth.ts';
import { serveWeb } from './web-static.ts';
import { registerBilling, startBillingWorker } from './billing.ts';
import { registerEngini } from './engini.ts';
import { registerArchive } from './archive.ts';
import { registerActivity } from './activity.ts';
import { registerDashboard } from './dashboard.ts';
import { License, registerLicenseRoutes } from './license.ts';
import { LicenseError } from '@erp4/licensing';
import { AiError, type Llm, type ProviderConfig } from '@erp4/ai';

export interface AppPools {
  /** erp4_runtime: every request, under RLS. */
  runtime: Pool;
  /** erp4_studio: applies changesets (ADR-0006). Optional: without it Studio routes return 503. */
  studio?: Pool | undefined;
}

export interface AppOptions {
  /**
   * Development identity from headers (x-erp4-user, x-erp4-companies), for this machine only.
   * Real login (auth.ts: password, Google, Microsoft, SSO) always works; this is off unless set.
   */
  devAuth: boolean;
  /** Port the server listens on (used for MCP Host checks). */
  port?: number;
  /** Builds model clients for the AI layer; tests inject a scripted one. */
  llmFactory?: (cfg: ProviderConfig) => Llm;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Builds the HTTP app. Pools are injected so tests can use their own databases. */
export function buildApp(
  pools: Pool | AppPools,
  opts: AppOptions = { devAuth: false },
): FastifyInstance {
  const { runtime, studio } = 'query' in pools ? { runtime: pools, studio: undefined } : pools;
  // Behind a TLS proxy, ERP4_TRUST_PROXY names it (addresses or "true"), so per-address limits
  // and session records see the person's address, not the proxy's.
  const proxy = process.env['ERP4_TRUST_PROXY'];
  // "true" trusts every hop; a number trusts that many hops (Railway: 1), so a client cannot
  // choose its own address with a forged X-Forwarded-For; otherwise the proxies' addresses.
  const trustProxy: boolean | number | string[] | undefined = !proxy
    ? undefined
    : proxy === 'true'
      ? true
      : /^\d+$/.test(proxy)
        ? Number(proxy)
        : proxy.split(',').map((x) => x.trim());
  const app = Fastify({
    logger: false,
    ...(trustProxy === undefined ? {} : { trustProxy: trustProxy as boolean }),
  });
  const bus = new CommandBus(runtime);
  const catalog = new Catalog();
  registerDataCommands(bus);

  const actorOf = async (req: FastifyRequest, reply: FastifyReply): Promise<Actor | null> => {
    const auth = String(req.headers.authorization ?? '');
    if (auth.startsWith('Bearer ')) {
      const agent = await resolveToken(runtime, auth.slice(7).trim());
      if (!agent) {
        void reply
          .code(401)
          .send({ error: 'unauthenticated', message: 'invalid or revoked token' });
        return null;
      }
      // A token an AI client got through OAuth is for the MCP server only (RFC 8707).
      if (agent.agent?.audience === 'mcp' && !/^\/mcp(\?|$)/.test(req.url)) {
        void reply.code(403).send({ error: 'forbidden', message: 'this token is for /mcp only' });
        return null;
      }
      return agent;
    }
    // A person logged in through the browser (session cookie).
    const session = await sessionActor(runtime, req);
    if (session === 'csrf') {
      void reply.code(403).send({ error: 'forbidden', message: 'missing CSRF header' });
      return null;
    }
    if (session && session !== 'invalid') return session;
    if (!opts.devAuth) {
      void reply.code(401).send({ error: 'unauthenticated', message: 'please log in' });
      return null;
    }
    const userId = String(req.headers['x-erp4-user'] ?? '');
    const companyIds = String(req.headers['x-erp4-companies'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!UUID.test(userId) || companyIds.some((c) => !UUID.test(c))) {
      void reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    return { userId, companyIds };
  };

  /** Studio actions need the 'owner' role in at least one of the actor's companies. */
  const canAdminStudio = async (actor: Actor): Promise<boolean> => {
    if (!studio) return false;
    const r = await studio.query(
      `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
       where ur.user_id = $1 and r.key = 'owner' and ur.company_id = any ($2::uuid[]) limit 1`,
      [actor.userId, actor.companyIds],
    );
    return (r.rowCount ?? 0) > 0;
  };

  /** AI settings and spend are per company: owner of that company. */
  const canAdminCompany = async (actor: Actor, companyId: string): Promise<boolean> => {
    if (!studio) return false;
    const r = await studio.query(
      `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
       where ur.user_id = $1 and r.key = 'owner' and ur.company_id = $2 limit 1`,
      [actor.userId, companyId],
    );
    return (r.rowCount ?? 0) > 0;
  };

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AuthBusy)
      return reply.code(429).send({ error: 'busy', message: 'too many logins at once; try again' });
    if (err instanceof CommandValidationError)
      return reply.code(400).send({ error: 'invalid', issues: err.issues });
    if (err instanceof ZodError)
      return reply.code(400).send({ error: 'invalid', issues: err.issues });
    if (err instanceof CommandDeniedError) return reply.code(403).send({ error: 'forbidden' });
    if (err instanceof IdempotencyConflictError)
      return reply.code(409).send({ error: 'idempotency_conflict' });
    if (err instanceof UnknownEntityError) return reply.code(404).send({ error: 'not_found' });
    if (err instanceof BadRequestError)
      return reply.code(400).send({ error: 'bad_request', message: err.message });
    if (err instanceof AiError)
      return reply.code(502).send({ error: 'ai_failed', message: err.message });
    if (err instanceof LicenseError)
      return reply.code(402).send({ error: 'license_required', message: err.message });
    if (err instanceof ChangesetStateError)
      return reply.code(409).send({ error: 'changeset_state', message: err.message });
    // Business-rule refusals are the caller's to fix: 422 with our own message.
    if (
      err instanceof ArError ||
      err instanceof ApError ||
      err instanceof BankError ||
      err instanceof PostingError ||
      err instanceof InventoryError ||
      err instanceof PurchasingError ||
      err instanceof SpendError ||
      err instanceof SalesError ||
      err instanceof AssetsError ||
      err instanceof ManufacturingError ||
      err instanceof ImportsError ||
      err instanceof EntityNotFound ||
      err instanceof ContractError ||
      err instanceof CustomValueError
    ) {
      return reply.code(422).send({ error: 'rejected', message: err.message });
    }
    const pg = err as { code?: string; message?: string };
    // Messages raised by our own triggers (immutability, closed periods) are safe to show.
    if (pg.code === 'P0001')
      return reply.code(422).send({ error: 'rejected', message: pg.message });
    // Foreign-key and uniqueness violations: conflict, without echoing database detail.
    if (pg.code === '23503' || pg.code === '23505')
      return reply.code(409).send({ error: 'conflict' });
    // Check, range, format and not-null violations come from user input: refuse, without detail.
    if (['23514', '22003', '22P02', '23502', '22007', '22008'].includes(pg.code ?? ''))
      return reply
        .code(422)
        .send({ error: 'rejected', message: 'a value is missing, out of range or invalid' });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500)
      return reply.code(status).send({ error: 'bad_request', message: (err as Error).message });
    process.stderr.write(`[erp4] unhandled error: ${(err as Error).stack ?? String(err)}\n`);
    return reply.code(500).send({ error: 'internal' });
  });

  app.get('/health', async (_req, reply) => {
    try {
      await runtime.query('select 1');
      return { status: 'ok', db: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'degraded', db: 'unreachable' });
    }
  });

  if (opts.devAuth) {
    // Dev header auth trusts the local machine: refuse other Host values (DNS rebinding),
    // except for token callers, who authenticate every request.
    app.addHook('onRequest', async (req, reply) => {
      if (String(req.headers.authorization ?? '').startsWith('Bearer ')) return;
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
      if (host && !['localhost', '127.0.0.1', '[::1]'].includes(host))
        return reply
          .code(421)
          .send({ error: 'misdirected', message: 'dev auth accepts local hosts only' });
    });
    /** Development only: the demo owner from `pnpm db:seed`, so the web app can sign in. */
    app.get('/v1/dev/identity', async (_req, reply) => {
      if (!studio) return reply.code(503).send({ error: 'studio_unavailable' });
      const u = await studio.query<{ id: string }>(
        "select id from core.app_user where email = 'owner@demo.test'",
      );
      const userId = u.rows[0]?.id;
      if (!userId) return reply.code(404).send({ error: 'run pnpm db:seed first' });
      const c = await studio.query<{ id: string; code: string }>(
        'select distinct c.id, c.code from core.user_role ur join core.company c on c.id = ur.company_id where ur.user_id = $1 order by c.code',
        [userId],
      );
      const companyIds = c.rows.map((r) => r.id);
      const il = c.rows.find((r) => r.code === 'DEMO-IL')?.id ?? companyIds[0];
      return { userId, companyIds, companyId: il };
    });
  }

  app.get('/v1/openapi.json', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    const r = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      (c) =>
        c.query<{ key: string }>(
          "select key from meta.entity where storage = 'ext' and archived_at is null order by key",
        ),
    );
    return buildOpenApi(
      r.rows.map((x) => x.key),
      catalog,
    );
  });

  // ---- Metadata (read) ----
  app.get('/v1/meta/entities', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    const r = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      (c) =>
        c.query(
          `select e.key, e.label_he, e.label_en, e.storage,
              coalesce(json_agg(json_build_object('key', f.key, 'type', f.type, 'label_he', f.label_he,
                'label_en', f.label_en, 'required', f.required, 'options', f.options, 'system', f.is_system)
                order by f.position) filter (where f.id is not null), '[]') as fields
         from meta.entity e left join meta.field f on f.entity_id = e.id and f.archived_at is null
        where e.archived_at is null group by e.id order by e.key`,
        ),
    );
    return { entities: r.rows };
  });

  app.get('/v1/meta/forms', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    const r = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      (c) =>
        c.query(
          `select f.key, f.label_he, f.label_en, e.key as entity, p.key as parent_form, f.position
         from meta.form f join meta.entity e on e.id = f.entity_id
         left join meta.form p on p.id = f.parent_form_id
        where f.archived_at is null order by f.position, f.key`,
        ),
    );
    return { forms: r.rows };
  });

  // ---- Data ----
  app.get<{
    Params: { entity: string };
    Querystring: { parentId?: string; limit?: string; offset?: string };
  }>('/v1/data/:entity', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    const { parentId } = req.query;
    if (parentId && !UUID.test(parentId))
      return reply.code(400).send({ error: 'invalid parentId' });
    const rows = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      async (c) => {
        const def = await loadEntityDef(c, req.params.entity);
        return listRows(c, def, {
          parentId,
          limit: intParam(req.query.limit, 100),
          offset: intParam(req.query.offset, 0),
        });
      },
    );
    return { rows };
  });

  const idemKey = (req: FastifyRequest): string => {
    const k = String(req.headers['idempotency-key'] ?? '');
    return k.length <= 200 ? k : '';
  };
  const intParam = (v: string | undefined, dflt: number): number => {
    const n = v === undefined ? dflt : Number(v);
    if (!Number.isInteger(n) || n < 0)
      throw new BadRequestError('limit and offset must be non-negative integers');
    return n;
  };

  app.post<{
    Params: { entity: string };
    Body: { companyId: string; values: Record<string, unknown> };
  }>('/v1/data/:entity', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    if (!canRun(actor, 'data.create')) return reply.code(403).send({ error: 'forbidden' });
    if (actor.agent?.writeMode === 'approval')
      return reply.code(403).send({
        error: 'forbidden',
        message: 'this agent needs approval for every write; table rows are entered by people',
      });
    if (!idemKey(req))
      return reply.code(400).send({ error: 'Idempotency-Key header is required (max 200 chars)' });
    const r = await bus.execute(
      'data.create',
      { entity: req.params.entity, companyId: req.body?.companyId, values: req.body?.values ?? {} },
      { principal: principalOf(actor), companyIds: actor.companyIds },
      idemKey(req),
    );
    return reply.code(r.replayed ? 200 : 201).send(r);
  });

  app.patch<{ Params: { entity: string; id: string }; Body: { values: Record<string, unknown> } }>(
    '/v1/data/:entity/:id',
    async (req, reply) => {
      const actor = await actorOf(req, reply);
      if (!actor) return reply;
      if (!canRun(actor, 'data.update')) return reply.code(403).send({ error: 'forbidden' });
      if (actor.agent?.writeMode === 'approval')
        return reply.code(403).send({
          error: 'forbidden',
          message: 'this agent needs approval for every write; table rows are edited by people',
        });
      if (!idemKey(req))
        return reply
          .code(400)
          .send({ error: 'Idempotency-Key header is required (max 200 chars)' });
      return bus.execute(
        'data.update',
        { entity: req.params.entity, id: req.params.id, values: req.body?.values ?? {} },
        { principal: principalOf(actor), companyIds: actor.companyIds },
        idemKey(req),
      );
    },
  );

  // ---- Studio changesets ----
  const studioGuard = async (req: FastifyRequest, reply: FastifyReply): Promise<Actor | null> => {
    const actor = await actorOf(req, reply);
    if (!actor) return null;
    if (actor.agent) {
      // Schema changes need a person: agents may read metadata but not change it.
      void reply.code(403).send({ error: 'forbidden', message: 'agents cannot change the schema' });
      return null;
    }
    if (!studio) {
      void reply.code(503).send({ error: 'studio_unavailable' });
      return null;
    }
    if (!(await canAdminStudio(actor))) {
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return actor;
  };

  app.post<{
    Body: { title?: string; source?: 'prompt' | 'click' | 'api'; prompt?: string; plan: unknown };
  }>('/v1/changesets', async (req, reply) => {
    const actor = await studioGuard(req, reply);
    if (!actor || !studio) return reply;
    const r = await proposeChangeset(studio, {
      title: req.body?.title ?? 'Untitled change',
      source: req.body?.source ?? 'api',
      ...(req.body?.prompt ? { prompt: req.body.prompt } : {}),
      plan: req.body?.plan,
      createdBy: actor.userId,
    });
    return reply.code(r.status === 'validated' ? 201 : 422).send(r);
  });

  app.post<{ Params: { id: string } }>('/v1/changesets/:id/dry-run', async (req, reply) => {
    const actor = await studioGuard(req, reply);
    if (!actor || !studio) return reply;
    return dryRunChangeset(studio, req.params.id);
  });

  app.post<{ Params: { id: string }; Body: { planHash: string } }>(
    '/v1/changesets/:id/approve',
    async (req, reply) => {
      const actor = await studioGuard(req, reply);
      if (!actor || !studio) return reply;
      await approveChangeset(studio, req.params.id, actor.userId, String(req.body?.planHash ?? ''));
      return { status: 'approved' };
    },
  );

  app.post<{ Params: { id: string }; Body: { planHash: string } }>(
    '/v1/changesets/:id/apply',
    async (req, reply) => {
      const actor = await studioGuard(req, reply);
      if (!actor || !studio) return reply;
      const version = await applyChangeset(
        studio,
        req.params.id,
        actor.userId,
        String(req.body?.planHash ?? ''),
      );
      return { status: 'applied', version };
    },
  );

  app.post<{ Params: { id: string } }>('/v1/changesets/:id/rollback', async (req, reply) => {
    const actor = await studioGuard(req, reply);
    if (!actor || !studio) return reply;
    const version = await rollbackChangeset(studio, req.params.id, actor.userId);
    return { status: 'rolled_back', version };
  });

  const deps: Deps = { app, runtime, bus, actorOf, catalog };
  registerFinance(deps);
  registerOperations(deps);
  registerForms(deps);
  registerContracts(deps);
  registerDocuments(deps);
  registerOAuth(deps);
  registerBilling(deps);
  registerEngini(deps);
  registerArchive(deps);
  registerActivity(deps);
  if (process.env['ERP4_SCHEDULER'] !== 'off' && !process.env['VITEST']) {
    const stop = startBillingWorker(deps);
    app.addHook('onClose', async () => stop());
  }
  registerDashboard(deps);
  registerAgentAccess(deps);
  registerGovernance(deps);
  registerIntegrations(deps);
  registerNotifications(deps);
  startIntegrationWorker(app, deps);
  registerFoundations(deps);
  registerApps(deps);
  registerDemo(deps);
  registerOpening(deps);
  registerMigration(deps);
  registerExcelMigration(deps);
  const ai = registerAi({
    app,
    runtime,
    studio,
    actorOf,
    canAdminCompany,
    catalog,
    llmFactory: opts.llmFactory,
  });
  registerSpend(deps, ai);
  const license = new License();
  app.addHook('onReady', async () => license.load(studio));
  registerLicenseRoutes({ app, studio, license, actorOf, canAdminStudio });
  // Company SSO (any OpenID Connect provider) is an ERP4 Custom feature; Google, Microsoft and
  // passwords are in the free core.
  registerAuth(deps, { devAuth: opts.devAuth, license });
  registerCustomModules(app, deps, license);
  registerSurfaceRoutes(deps);
  registerMcp(deps, opts.port ?? 3000);

  serveWeb(app, process.env['ERP4_WEB_DIR']);
  return app;
}
