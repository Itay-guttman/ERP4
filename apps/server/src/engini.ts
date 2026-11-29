import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { Engini } from '@engini/sdk';
import { open, seal, withSession } from '@erp4/kernel';
import type { Actor, Deps } from './api-surface.ts';

/**
 * Engini is ERP4's integration and automation engine. A company connects its Engini account once
 * (one workspace-scoped API key); from then on ERP4:
 * - lists, turns on/off and runs the company's Engini workflows, and shows their run history;
 * - connects the company's other apps (Gmail, Salesforce, monday, Priority...) through Engini's
 *   OAuth, from inside ERP4;
 * - turns ERP4 events into Engini workflows: it creates the workflow in Engini (turned off) with a
 *   webhook trigger, points a signed ERP4 webhook at it, and opens Engini's designer to finish it.
 * Integrations and automations run only through Engini (invariant 12). Reference: Engini
 * Developer API (https://docs.engini.ai/developers), SDK @engini/sdk.
 */

export const ENGINI_APP = 'https://app.engini.io';

/** The Engini client for one company, or null when it has not connected Engini. */
export async function enginiFor(
  c: PoolClient,
  companyId: string,
): Promise<{ client: Engini; workspaceId: string } | null> {
  const r = (
    await c.query<{ key_sealed: string; workspace_id: string }>(
      'select key_sealed, workspace_id from intg.engini_account where company_id = $1',
      [companyId],
    )
  ).rows[0];
  if (!r) return null;
  return { client: makeClient(open(r.key_sealed)), workspaceId: r.workspace_id };
}

let makeClient = (apiKey: string) =>
  new Engini({
    apiKey,
    ...(process.env['ENGINI_API_URL'] ? { baseUrl: process.env['ENGINI_API_URL'] } : {}),
  });
/** Tests stand in for Engini. */
export const setEnginiClientFactory = (f: (apiKey: string) => Engini) => {
  makeClient = f;
};

/** Engini's own messages are shown to the person; keys never appear in them. */
const enginiError = (reply: FastifyReply, err: unknown) => {
  const e = err as {
    status?: number;
    code?: string;
    errorCode?: string;
    message?: string;
    fix?: string;
  };
  const status = e.status === 401 || e.status === 403 ? 422 : 502;
  return reply.code(status).send({
    error: 'engini',
    code: e.code ?? e.errorCode ?? null,
    message: [e.message ?? 'Engini did not answer', e.fix]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 500),
  });
};

export function registerEngini(deps: Deps): void {
  const { app, runtime } = deps;

  const person = async (req: FastifyRequest, reply: FastifyReply, companyId: string) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    if (a.agent) {
      void reply
        .code(403)
        .send({ error: 'forbidden', message: 'people connect and manage Engini' });
      return null;
    }
    if (!a.companyIds.includes(companyId)) {
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return a;
  };
  const owner = async (a: Actor, companyId: string) =>
    withSession(runtime, { principalId: a.userId, companyIds: [companyId] }, async (c) =>
      Boolean(
        (
          await c.query(
            `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
              where ur.user_id = $1 and ur.company_id = $2 and r.key = 'owner' limit 1`,
            [a.userId, companyId],
          )
        ).rowCount,
      ),
    );
  /** Runs fn with the company's Engini client (404 when not connected). */
  const withEngini = async <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    companyId: string,
    needOwner: boolean,
    fn: (client: Engini, a: Actor) => Promise<T>,
  ) => {
    const a = await person(req, reply, companyId);
    if (!a) return reply;
    if (needOwner && !(await owner(a, companyId)))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'the company owner manages Engini' });
    const e = await withSession(runtime, { principalId: a.userId, companyIds: [companyId] }, (c) =>
      enginiFor(c, companyId),
    );
    if (!e)
      return reply
        .code(409)
        .send({ error: 'engini_not_connected', message: 'connect Engini first' });
    try {
      return await fn(e.client, a);
    } catch (err) {
      return enginiError(reply, err);
    }
  };
  const companyOf = (q: unknown) => z.uuid().parse((q as { companyId?: string }).companyId);

  app.get('/v1/engini/status', async (req, reply) => {
    const companyId = companyOf(req.query);
    const a = await person(req, reply, companyId);
    if (!a) return reply;
    const row = (
      await withSession(runtime, { principalId: a.userId, companyIds: [companyId] }, (c) =>
        c.query(
          `select key_hint, workspace_id, environment_id, workspace_name, account_email, connected_at
             from intg.engini_account where company_id = $1`,
          [companyId],
        ),
      )
    ).rows[0];
    return {
      connected: Boolean(row),
      /** Workflows, runs and connected apps are shown to the owner. */
      owner: await owner(a, companyId),
      account: row ?? null,
      links: {
        app: ENGINI_APP,
        signUp: ENGINI_APP,
        apiKeys: ENGINI_APP,
        docs: 'https://docs.engini.ai/developers/get-started/api-keys',
      },
    };
  });

  /** Connect: one API key, tied to one Engini workspace (checked with Engini before it is kept). */
  app.post('/v1/engini/connect', async (req, reply) => {
    const x = z
      .object({
        companyId: z.uuid(),
        apiKey: z
          .string()
          .trim()
          .regex(/^eng_[A-Za-z0-9_-]{10,200}$/, 'an Engini API key starts with eng_'),
      })
      .parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    if (!(await owner(a, x.companyId)))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'the company owner connects Engini' });
    let who: Record<string, unknown>;
    try {
      who = (await makeClient(x.apiKey).auth.whoami()) as unknown as Record<string, unknown>;
    } catch (err) {
      return enginiError(reply, err);
    }
    const ws = (who['workspace'] ?? {}) as Record<string, unknown>;
    const env = (who['environment'] ?? {}) as Record<string, unknown>;
    const workspaceId = String(ws['id'] ?? who['workspaceId'] ?? '');
    // Writes (creating and running workflows) need a key made for one workspace.
    if (!workspaceId)
      return reply.code(422).send({
        error: 'engini_key_scope',
        message: 'create the key for one workspace and environment (Engini → API Keys)',
      });
    await withSession(runtime, { principalId: a.userId, companyIds: [x.companyId] }, (c) =>
      c.query(
        `insert into intg.engini_account (company_id, key_sealed, key_hint, workspace_id, environment_id, workspace_name, account_email, connected_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (company_id) do update set key_sealed = excluded.key_sealed, key_hint = excluded.key_hint,
           workspace_id = excluded.workspace_id, environment_id = excluded.environment_id, workspace_name = excluded.workspace_name,
           account_email = excluded.account_email, connected_by = excluded.connected_by, connected_at = now()`,
        [
          x.companyId,
          seal(x.apiKey),
          `${x.apiKey.slice(0, 8)}…${x.apiKey.slice(-4)}`,
          workspaceId,
          env['id'] ? String(env['id']) : null,
          ws['name'] ? String(ws['name']) : null,
          who['email'] ? String(who['email']) : null,
          a.userId,
        ],
      ),
    );
    return { ok: true, workspace: ws['name'] ?? workspaceId };
  });

  app.post('/v1/engini/disconnect', async (req, reply) => {
    const x = z.object({ companyId: z.uuid() }).parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    if (!(await owner(a, x.companyId))) return reply.code(403).send({ error: 'forbidden' });
    // The ERP4 webhooks behind Engini automations stop too: no company events go to a workspace
    // that is no longer connected.
    await withSession(runtime, { principalId: a.userId, companyIds: [x.companyId] }, async (c) => {
      await c.query(
        `update intg.webhook set enabled = false
          where company_id = $1 and id in (select webhook_id from intg.engini_automation where company_id = $1)`,
        [x.companyId],
      );
      await c.query('delete from intg.engini_automation where company_id = $1', [x.companyId]);
      await c.query('delete from intg.engini_account where company_id = $1', [x.companyId]);
    });
    return { ok: true };
  });

  // ---- Workflows and their runs ----
  // Workflows, runs and connected apps carry company data: the owner sees them.
  app.get('/v1/engini/workflows', async (req, reply) => {
    const companyId = companyOf(req.query);
    return withEngini(req, reply, companyId, true, async (client) => {
      const page = await client.workflows.listPage({ top: 100, sort: 'updatedAt desc' } as never);
      return page.items ?? [];
    });
  });
  app.post<{ Params: { id: string } }>('/v1/engini/workflows/:id/enabled', async (req, reply) => {
    const x = z.object({ companyId: z.uuid(), enabled: z.boolean() }).parse(req.body);
    const id = z.coerce.number().int().positive().parse(req.params.id);
    return withEngini(req, reply, x.companyId, true, (client) =>
      client.workflows.setEnabled(id, x.enabled),
    );
  });
  app.post<{ Params: { id: string } }>('/v1/engini/workflows/:id/run', async (req, reply) => {
    const x = z
      .object({ companyId: z.uuid(), body: z.record(z.string(), z.unknown()).default({}) })
      .parse(req.body);
    const id = z.coerce.number().int().positive().parse(req.params.id);
    return withEngini(req, reply, x.companyId, true, (client) => client.workflows.run(id, x.body));
  });
  app.get('/v1/engini/executions', async (req, reply) => {
    const q = z
      .object({ companyId: z.uuid(), workflowId: z.coerce.number().int().positive().optional() })
      .parse(req.query);
    return withEngini(req, reply, q.companyId, true, async (client) => {
      const page = await client.executions.listPage({
        top: 30,
        ...(q.workflowId ? { workflowId: q.workflowId } : {}),
      } as never);
      return (page as { items?: unknown[] }).items ?? [];
    });
  });

  // ---- Apps connected through Engini ----
  app.get('/v1/engini/connections', async (req, reply) =>
    withEngini(req, reply, companyOf(req.query), true, (client) => client.connections.list()),
  );
  app.get('/v1/engini/apps', async (req, reply) => {
    const q = z.object({ companyId: z.uuid(), q: z.string().max(80).default('') }).parse(req.query);
    return withEngini(req, reply, q.companyId, false, (client) =>
      client.applications.list({ ...(q.q ? { search: q.q } : {}), limit: 30 }),
    );
  });
  app.get<{ Params: { slug: string } }>('/v1/engini/apps/:slug', async (req, reply) =>
    withEngini(req, reply, companyOf(req.query), false, (client) =>
      client.applications.get(
        z
          .string()
          .regex(/^[a-z0-9_-]{1,80}$/)
          .parse(req.params.slug),
      ),
    ),
  );
  /** Start connecting an app (OAuth): the person signs in on the app's own page. */
  app.post<{ Params: { slug: string } }>('/v1/engini/apps/:slug/sign-in', async (req, reply) => {
    const x = z
      .object({ companyId: z.uuid(), authenticationId: z.number().int().nonnegative() })
      .parse(req.body);
    return withEngini(req, reply, x.companyId, true, (client) =>
      client.connections.getSignInUrl(
        z
          .string()
          .regex(/^[a-z0-9_-]{1,80}$/)
          .parse(req.params.slug),
        x.authenticationId,
      ),
    );
  });
  /** After the sign-in: create the connection from it. */
  app.post('/v1/engini/sign-in/finish', async (req, reply) => {
    const x = z
      .object({
        companyId: z.uuid(),
        state: z.string().min(1).max(200),
        application: z.string().regex(/^[a-z0-9_-]{1,80}$/),
        authenticationId: z.number().int().nonnegative(),
        name: z.string().trim().min(1).max(100),
      })
      .parse(req.body);
    return withEngini(req, reply, x.companyId, true, async (client) => {
      const s = (await client.connections.getSignInStatus(x.state)) as unknown as {
        status?: string;
      };
      if (s.status !== 'signed_in') return { done: false, status: s.status ?? 'pending' };
      const conn = await client.connections.create(
        x.application,
        x.name,
        x.authenticationId,
        {},
        { oauthState: x.state },
      );
      return { done: true, connection: conn };
    });
  });

  // ---- ERP4 events → Engini workflows ----
  app.get('/v1/engini/automations', async (req, reply) => {
    const companyId = companyOf(req.query);
    const a = await person(req, reply, companyId);
    if (!a) return reply;
    return (
      await withSession(runtime, { principalId: a.userId, companyIds: [companyId] }, (c) =>
        c.query(
          'select id, workflow_id, name, scope, created_at from intg.engini_automation where company_id = $1 order by created_at desc',
          [companyId],
        ),
      )
    ).rows;
  });

  /**
   * "When this happens in ERP4, run an Engini workflow": creates the workflow in Engini (turned
   * off) with a webhook trigger, points a signed ERP4 webhook at it, and returns the designer link
   * to add the steps (send an email, update a CRM, post to Slack...) and turn it on.
   */
  app.post('/v1/engini/automations', async (req, reply) => {
    const x = z
      .object({
        companyId: z.uuid(),
        name: z.string().trim().min(1).max(200),
        scope: z.string().regex(/^(\*|[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)$/),
      })
      .parse(req.body);
    return withEngini(req, reply, x.companyId, true, async (client, a) => {
      // The webhook trigger, as Engini's catalog names it. [VERIFY against a live workspace]
      const hits = await client.workflows.searchCatalog({ q: 'webhook', kind: 'trigger', top: 10 });
      const trigger = hits.find((h) => /webhook/i.test(String(h.slug))) ?? hits[0];
      if (!trigger)
        return reply
          .code(502)
          .send({ error: 'engini', message: 'Engini offered no webhook trigger' });
      const plan = {
        name: x.name,
        trigger: {
          key: 'erp4_event',
          type: 'action',
          tool: String(trigger.slug),
          connection: 'none',
          inputs: {},
        },
        steps: [],
      };
      const compiled = (await client.workflows.compile({ plan } as never)) as unknown as {
        hasErrors?: boolean;
        diagnostics?: { message?: string }[];
      };
      if (compiled.hasErrors)
        return reply.code(422).send({
          error: 'engini_plan',
          message: (compiled.diagnostics ?? [])
            .map((d) => d.message)
            .filter(Boolean)
            .join('; ')
            .slice(0, 500),
        });
      const created = (await client.workflows.create({ plan } as never)) as unknown as {
        workflowId: number;
        designerUrl?: string;
        webhookUrl?: string;
      };
      if (!created.webhookUrl) {
        await client.workflows.delete(created.workflowId).catch(() => undefined);
        return reply
          .code(502)
          .send({ error: 'engini', message: 'the workflow has no webhook address yet' });
      }
      // A signed ERP4 webhook (outbound guard, retries, delivery log) to the workflow's address.
      // If ERP4 cannot record it, the empty workflow just made in Engini is removed again.
      const hook = await withSession(
        runtime,
        { principalId: a.userId, companyIds: [x.companyId] },
        async (c) => {
          const secret = randomBytes(24).toString('base64url');
          const h = (
            await c.query<{ id: string }>(
              `insert into intg.webhook (company_id, name, provider, url, scopes, secret_sealed, created_by, since_seq)
             values ($1,$2,'engini',$3,$4,$5,$6, (select coalesce(max(seq), 0) from audit.command_log where company_id = $1)) returning id`,
              [
                x.companyId,
                `Engini: ${x.name}`.slice(0, 100),
                created.webhookUrl,
                x.scope === '*' ? [] : [x.scope],
                seal(secret),
                a.userId,
              ],
            )
          ).rows[0]?.id as string;
          await c.query(
            'insert into intg.engini_automation (company_id, workflow_id, name, scope, webhook_id, created_by) values ($1,$2,$3,$4,$5,$6)',
            [x.companyId, created.workflowId, x.name, x.scope, h, a.userId],
          );
          return h;
        },
      ).catch(async (err: unknown) => {
        await client.workflows.delete(created.workflowId).catch(() => undefined);
        throw err;
      });
      return {
        workflowId: created.workflowId,
        designerUrl: created.designerUrl ?? `${ENGINI_APP}`,
        webhookId: hook,
      };
    });
  });

  /** Stops an automation: its ERP4 webhook is turned off and its Engini workflow turned off. */
  app.post<{ Params: { id: string } }>('/v1/engini/automations/:id/delete', async (req, reply) => {
    const x = z.object({ companyId: z.uuid() }).parse(req.body);
    const id = z.uuid().parse(req.params.id);
    return withEngini(req, reply, x.companyId, true, async (client, a) => {
      const row = await withSession(
        runtime,
        { principalId: a.userId, companyIds: [x.companyId] },
        async (c) => {
          const r = (
            await c.query<{ workflow_id: string; webhook_id: string | null }>(
              'delete from intg.engini_automation where company_id = $1 and id = $2 returning workflow_id, webhook_id',
              [x.companyId, id],
            )
          ).rows[0];
          if (r?.webhook_id)
            await c.query(
              'update intg.webhook set enabled = false where company_id = $1 and id = $2',
              [x.companyId, r.webhook_id],
            );
          return r;
        },
      );
      if (!row) return reply.code(404).send({ error: 'not_found' });
      await client.workflows.setEnabled(Number(row.workflow_id), false).catch(() => undefined);
      return { ok: true };
    });
  });
}
