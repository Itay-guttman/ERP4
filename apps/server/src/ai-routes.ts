import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { open, seal, withSession } from '@erp4/kernel';
import { loadSnapshot, proposeChangeset } from '@erp4/metadata';
import {
  AiError,
  createLlm,
  DEFAULT_MODELS,
  answerFromRows,
  pickQuery,
  widgetFromPrompt,
  routeIntent,
  actionFromPrompt,
  type SourceSpec,
  planFromPrompt,
  PROVIDER_KINDS,
  type PlanOutcome,
  type PlanUsage,
  type QuerySpec,
  type Llm,
  type ProviderConfig,
} from '@erp4/ai';
import { canRun, type Actor } from './api-surface.ts';
import type { Catalog } from './catalog.ts';
import { FORMS } from './forms.ts';
import { MODULES } from '@erp4/foundations';

/**
 * The AI layer's routes (Phase 6): provider settings (BYO key, sealed), the usage and free-credits
 * meter, and prompt-to-plan for Studio. Only people use these: agents bring their own model over
 * MCP and never spend the company's credits or change its schema.
 */

export interface AiDeps {
  app: FastifyInstance;
  runtime: Pool;
  studio: Pool | undefined;
  actorOf: (req: FastifyRequest, reply: FastifyReply) => Promise<Actor | null>;
  /** Owner of this very company (AI settings and spend are per company). */
  canAdminCompany: (actor: Actor, companyId: string) => Promise<boolean>;
  catalog: Catalog;
  /** Builds a model client; tests inject a scripted one. */
  llmFactory?: ((cfg: ProviderConfig) => Llm) | undefined;
}

const settingsInput = z.object({
  companyId: z.uuid(),
  kind: z.enum(PROVIDER_KINDS),
  model: z.string().max(100).default(''),
  baseUrl: z
    .url()
    .max(500)
    .refine((u) => {
      const x = new URL(u);
      return !x.username && !x.password && !x.search && !x.hash;
    }, 'the base URL may not carry credentials, a query or a fragment')
    .nullish(),
  /** Omit to keep the stored key. */
  apiKey: z.string().min(8).max(500).optional(),
});

const planInput = z.object({ companyId: z.uuid(), prompt: z.string().min(3).max(4000) });

const freeCredits = () => Number(process.env['ERP4_AI_FREE_CREDITS'] ?? 500);
/** Credits held while a plan runs on ERP4's key: two calls at most, capped output. */
const RESERVE = 30;
const PLATFORM_MAX_TOKENS = 4000;
const platformKey = () => process.env['ERP4_AI_PLATFORM_KEY'] ?? '';

/** Provider error text without anything that looks like a key, at most 300 characters. */
export const redactAi = (m: string) =>
  m
    .replace(/\b(sk|sk-ant|xai|gsk|AIza)[-_A-Za-z0-9]{8,}/g, '[key]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[…]')
    .slice(0, 300);

/** Provider errors that come from the company's AI setup. */
const SETUP_ERROR =
  /api key|reach the provider|private network|https base url|returned an error|unreadable reply/i;

/** "Test connection" spends a model call: 6 a minute per person. */
const testHits = new Map<string, number[]>();
const testLimit = (userId: string) => {
  const now = Date.now();
  const recent = (testHits.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 6) return false;
  recent.push(now);
  testHits.set(userId, recent);
  if (testHits.size > 5000) testHits.clear();
  return true;
};

/** Model work for other modules (reading invoices and receipts), metered like the assistant. */
export interface AiRunner {
  run<T>(
    a: Actor,
    companyId: string,
    fn: (llm: Llm, meter: (u: PlanUsage) => Promise<void>) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; status: number; body: unknown }>;
}

export function registerAi(d: AiDeps): AiRunner {
  const { app, runtime } = d;
  const factory = d.llmFactory ?? createLlm;

  const person = async (
    req: FastifyRequest,
    reply: FastifyReply,
    companyId: string,
  ): Promise<Actor | null> => {
    const actor = await d.actorOf(req, reply);
    if (!actor) return null;
    if (actor.agent) {
      void reply.code(403).send({
        error: 'forbidden',
        message: 'agents use their own model over MCP; the AI settings are for people',
      });
      return null;
    }
    if (!actor.companyIds.includes(companyId)) {
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return actor;
  };
  const session = (a: Actor, companyId: string) => ({
    principalId: a.userId,
    companyIds: [companyId],
  });

  const monthUsage = async (a: Actor, companyId: string) =>
    withSession(runtime, session(a, companyId), async (c) => {
      const r = await c.query<{ credits: string; calls: string; tokens: string }>(
        `select coalesce(sum(credits) filter (where platform), 0)::text as credits, count(*) filter (where provider <> 'erp4-reserve')::text as calls,
                coalesce(sum(input_tokens + output_tokens), 0)::text as tokens
           from ai.usage where company_id = $1 and used_at >= date_trunc('month', now())`,
        [companyId],
      );
      const u = r.rows[0];
      return {
        credits: Number(u?.credits ?? 0),
        calls: Number(u?.calls ?? 0),
        tokens: Number(u?.tokens ?? 0),
        allowance: freeCredits(),
      };
    });

  app.get<{ Querystring: { companyId?: string } }>('/v1/ai/settings', async (req, reply) => {
    const companyId = String(req.query.companyId ?? '');
    if (!z.uuid().safeParse(companyId).success) return reply.code(400).send({ error: 'invalid' });
    const a = await person(req, reply, companyId);
    if (!a) return reply;
    const p = await withSession(runtime, session(a, companyId), async (c) => {
      const r = await c.query<{
        kind: string;
        model: string;
        base_url: string | null;
        has_key: boolean;
      }>(
        'select kind, model, base_url, key_sealed is not null as has_key from ai.provider where company_id = $1',
        [companyId],
      );
      return r.rows[0] ?? null;
    });
    return {
      provider: p ? { kind: p.kind, model: p.model, baseUrl: p.base_url, hasKey: p.has_key } : null,
      platformAvailable: Boolean(platformKey()),
      kinds: PROVIDER_KINDS,
      defaultModels: DEFAULT_MODELS,
      usage: await monthUsage(a, companyId),
    };
  });

  app.put('/v1/ai/settings', async (req, reply) => {
    const x = settingsInput.parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    if (!(await d.canAdminCompany(a, x.companyId)))
      return reply.code(403).send({ error: 'forbidden', message: 'an owner sets the AI provider' });
    const customUrl = x.kind === 'azure_openai' || x.kind === 'openai_compatible';
    if (customUrl && !x.baseUrl)
      return reply.code(422).send({ error: 'invalid', message: 'this provider needs a base URL' });
    // Only providers that need one keep a base URL; the others always use their official endpoint.
    const baseUrl = customUrl ? (x.baseUrl ?? null) : null;
    const saved = await withSession(runtime, session(a, x.companyId), async (c) => {
      const prior = await c.query<{
        key_sealed: string | null;
        kind: string;
        base_url: string | null;
      }>('select key_sealed, kind, base_url from ai.provider where company_id = $1 for update', [
        x.companyId,
      ]);
      const p = prior.rows[0];
      // A stored key never follows a new destination: changing the provider or URL needs the key again.
      const sameTarget = p && p.kind === x.kind && (p.base_url ?? null) === baseUrl;
      const key = x.apiKey ? seal(x.apiKey) : sameTarget ? (p.key_sealed ?? null) : null;
      if (!key) return false;
      await c.query(
        `insert into ai.provider (company_id, kind, model, base_url, key_sealed, updated_by) values ($1,$2,$3,$4,$5,$6)
         on conflict (company_id) do update set kind = excluded.kind, model = excluded.model, base_url = excluded.base_url,
           key_sealed = excluded.key_sealed, updated_by = excluded.updated_by, updated_at = now()`,
        [x.companyId, x.kind, x.model, baseUrl, key, a.userId],
      );
      return true;
    });
    if (!saved)
      return reply.code(422).send({
        error: 'invalid',
        message: 'enter the API key again: the provider or its URL changed',
      });
    return { ok: true };
  });

  app.delete<{ Querystring: { companyId?: string } }>('/v1/ai/settings', async (req, reply) => {
    const companyId = String(req.query.companyId ?? '');
    if (!z.uuid().safeParse(companyId).success) return reply.code(400).send({ error: 'invalid' });
    const a = await person(req, reply, companyId);
    if (!a) return reply;
    if (!(await d.canAdminCompany(a, companyId)))
      return reply.code(403).send({ error: 'forbidden' });
    await withSession(runtime, session(a, companyId), (c) =>
      c.query('delete from ai.provider where company_id = $1', [companyId]),
    );
    return { ok: true };
  });

  /** The company's own provider, else ERP4's key while free credits remain. */
  const resolveLlm = async (
    a: Actor,
    companyId: string,
    /** Agents use only the company's own provider, never ERP4's free credits. */
    allowPlatform = true,
  ): Promise<
    { llm: Llm; platform: boolean; provider: string } | { error: string; code?: string }
  > => {
    const p = await withSession(runtime, session(a, companyId), async (c) => {
      const r = await c.query<{
        kind: ProviderConfig['kind'];
        model: string;
        base_url: string | null;
        key_sealed: string | null;
      }>('select kind, model, base_url, key_sealed from ai.provider where company_id = $1', [
        companyId,
      ]);
      return r.rows[0];
    });
    if (p?.key_sealed)
      return {
        llm: factory({
          kind: p.kind,
          model: p.model || DEFAULT_MODELS[p.kind],
          apiKey: open(p.key_sealed),
          baseUrl: p.base_url,
        }),
        platform: false,
        provider: p.kind,
      };
    if (!platformKey() || !allowPlatform)
      return {
        error: 'no AI provider is set; add your key in Settings → AI (ERP4 works without AI)',
      };
    // Check and reserve in one locked transaction, so parallel requests cannot overspend.
    const reserved = await withSession(runtime, session(a, companyId), async (c) => {
      await c.query("select pg_advisory_xact_lock(hashtext('ai.credits:' || $1))", [companyId]);
      const r = await c.query<{ credits: string }>(
        `select coalesce(sum(credits), 0)::text as credits from ai.usage
          where company_id = $1 and platform and used_at >= date_trunc('month', now())`,
        [companyId],
      );
      if (Number(r.rows[0]?.credits ?? 0) + RESERVE > freeCredits()) return false;
      await c.query(
        `insert into ai.usage (company_id, purpose, provider, model, platform, credits, used_by)
         values ($1, 'plan', 'erp4-reserve', 'reservation', true, $2, $3)`,
        [companyId, RESERVE, a.userId],
      );
      return true;
    });
    if (!reserved)
      return {
        error:
          'the free AI credits for this month are used up: upgrade your plan, or connect your own AI provider in Settings → AI',
        code: 'ai_credits_exhausted',
      };
    return {
      llm: factory({
        kind: 'anthropic',
        model: DEFAULT_MODELS.anthropic,
        apiKey: platformKey(),
        maxTokens: PLATFORM_MAX_TOKENS,
      }),
      platform: true,
      provider: 'erp4',
    };
  };

  type Run<T> = { ok: true; value: T } | { ok: false; status: number; body: unknown };

  /**
   * A provider's error: the owner sees its text (keys masked, cut short) to fix the setup; other
   * members see that the AI did not answer and who can fix it.
   */
  const aiFailed = async (a: Actor, companyId: string, err: Error) => ({
    ok: false as const,
    status: 502,
    body: {
      error: 'ai_failed',
      // Setup problems (key, address, network) are the owner's to fix; others (declined, cut off,
      // no action) are fixed by rephrasing and are shown as they are.
      message:
        !SETUP_ERROR.test(err.message) || (await d.canAdminCompany(a, companyId))
          ? redactAi(err.message)
          : 'the AI provider did not answer; the company owner can check Settings → AI',
    },
  });

  /** Runs model work for one request: provider or free credits, metering, reservation release. */
  const withLlm = async <T>(
    a: Actor,
    companyId: string,
    purpose: 'plan' | 'ask',
    fn: (llm: Llm, meter: (u: PlanUsage) => Promise<void>) => Promise<T>,
  ): Promise<Run<T>> => {
    let r: Awaited<ReturnType<typeof resolveLlm>>;
    try {
      r = await resolveLlm(a, companyId, !a.agent);
    } catch (err) {
      if (err instanceof AiError) return aiFailed(a, companyId, err);
      throw err;
    }
    if ('error' in r)
      return {
        ok: false,
        status: 409,
        body: {
          error: ('code' in r && r.code) || 'ai_unavailable',
          message: r.error,
          upgradeUrl: process.env['ERP4_UPGRADE_URL'] ?? 'https://erp-4.com/pricing',
        },
      };
    const rr = r;
    const meter = (u: PlanUsage) =>
      withSession(runtime, session(a, companyId), async (c) => {
        await c.query(
          `insert into ai.usage (company_id, purpose, provider, model, input_tokens, output_tokens, platform, credits, used_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            companyId,
            purpose,
            rr.provider,
            u.model,
            u.inputTokens,
            u.outputTokens,
            rr.platform,
            rr.platform ? Math.ceil((u.inputTokens + u.outputTokens) / 1000) : 0,
            a.userId,
          ],
        );
      });
    try {
      return { ok: true, value: await fn(rr.llm, meter) };
    } catch (err) {
      if (err instanceof AiError) return aiFailed(a, companyId, err);
      throw err;
    } finally {
      if (rr.platform)
        await withSession(runtime, session(a, companyId), (c) =>
          c.query(
            `insert into ai.usage (company_id, purpose, provider, model, platform, credits, used_by)
             values ($1, $2, 'erp4-reserve', 'release', true, $3, $4)`,
            [companyId, purpose, -RESERVE, a.userId],
          ),
        );
    }
  };

  const snapshot = async () => {
    if (!d.studio) throw new Error('studio unavailable');
    const sc = await d.studio.connect();
    try {
      return await loadSnapshot(sc);
    } finally {
      sc.release();
    }
  };

  /** Proposes a validated plan through the normal Studio path: nothing is applied here. */
  const propose = async (a: Actor, prompt: string, outcome: PlanOutcome) => {
    if (outcome.kind !== 'plan' || !d.studio) return outcome;
    const proposed = await proposeChangeset(d.studio, {
      title: outcome.plan.title,
      source: 'prompt',
      prompt,
      plan: outcome.plan,
      createdBy: a.userId,
    });
    return { kind: 'plan', plan: outcome.plan, attempts: outcome.attempts, changeset: proposed };
  };

  /** Read-only catalog queries the model may choose from (never AI or settings reads). */
  const querySpecs = (): QuerySpec[] =>
    [...d.catalog.queries.values()]
      .filter((q) => !q.name.startsWith('ai.'))
      .map((q) => ({
        name: q.name,
        summary: q.summary,
        params: (() => {
          try {
            const js = z.toJSONSchema(q.params.omit({ companyId: true }), {
              io: 'input',
              unrepresentable: 'any',
            }) as Record<string, unknown>;
            delete js['$schema'];
            return js;
          } catch {
            return {};
          }
        })(),
      }));

  const ask = async (
    a: Actor,
    companyId: string,
    question: string,
    llm: Llm,
    meter: (u: PlanUsage) => Promise<void>,
  ) => {
    const today = new Date().toISOString().slice(0, 10);
    const choice = await pickQuery(llm, question, querySpecs(), today, meter);
    if (choice.kind === 'unsupported')
      return { kind: 'unsupported' as const, reason: choice.reason };
    const q = d.catalog.queries.get(choice.query);
    if (!q) return { kind: 'unsupported' as const, reason: 'no query fits this question' };
    const params = q.params.safeParse({ ...choice.params, companyId });
    if (!params.success)
      return {
        kind: 'unsupported' as const,
        reason: 'the question needs details the query does not take',
      };
    // Under the person's own session: RLS limits the rows to what they may see.
    const result = await withSession(runtime, session(a, companyId), (c) =>
      q.run(c, params.data as Record<string, unknown> & { companyId: string }),
    );
    const rows = Array.isArray(result) ? result.slice(0, 200) : result;
    const text = await answerFromRows(llm, question, q.name, rows, meter);
    return {
      kind: 'answer' as const,
      text,
      query: q.name,
      params: choice.params,
      rows: Array.isArray(rows) ? rows.slice(0, 50) : rows,
      truncated: Array.isArray(result) && result.length > 200,
    };
  };

  /** Screens a widget may read, with field keys and types (names only: no data reaches the model). */
  const widgetSources = (): SourceSpec[] => [
    ...FORMS.map((f) => ({
      name: f.name,
      label: f.plural.en,
      fields: f.fields.map((x) => ({ key: x.key, type: x.type, label: x.label.en })),
    })),
    ...MODULES.flatMap((m) =>
      m.entities
        .filter((e) => e.customizable !== false)
        .map((e) => ({
          name: e.name,
          label: e.plural.en,
          fields: e.fields
            .filter((x) => !x.sensitive)
            .map((x) => ({ key: x.key, type: x.type, label: x.label.en })),
        })),
    ),
  ];

  /** A question in plain language → a checked dashboard widget (any member). */
  app.post('/v1/ai/widget', async (req, reply) => {
    const x = planInput.parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    const out = await withLlm(a, x.companyId, 'ask', (llm, meter) =>
      widgetFromPrompt(llm, x.prompt, widgetSources(), meter),
    );
    if (!out.ok) return reply.code(out.status).send(out.body);
    return out.value;
  });

  app.post('/v1/ai/plan', async (req, reply) => {
    const x = planInput.parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    if (!d.studio) return reply.code(503).send({ error: 'studio_unavailable' });
    if (!(await d.canAdminCompany(a, x.companyId)))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'an owner changes the system by prompt' });
    const snap = await snapshot();
    const out = await withLlm(a, x.companyId, 'plan', (llm, meter) =>
      planFromPrompt(llm, x.prompt, snap, meter),
    );
    if (!out.ok) return reply.code(out.status).send(out.body);
    return propose(a, x.prompt, out.value);
  });

  /**
   * The Home chat: owners may build (plan) or ask; other members ask. A data question is answered
   * through one read-only catalog query run under the person's own session.
   */
  /**
   * Commands the assistant may propose: business records only (never settings, AI, automations,
   * integrations, screens, migration or tokens), and only what this person may run.
   */
  const ACT_DENY =
    /^(ai|auto|intg|ui|doc|migration|mig|studio|meta|license|core|tokens?)\.|^ledger\.reverseOpening$|^form\.setCustom$/;
  const actionSpecs = (a: Actor, screen: string | undefined) => {
    const area = screen?.split('.')[0];
    const near: Record<string, string[]> = {
      ar: ['ar', 'sales'],
      sales: ['sales', 'ar', 'inv'],
      ap: ['ap', 'purch'],
      purch: ['purch', 'ap', 'inv'],
      inv: ['inv'],
      sub: ['sub', 'ar'],
      ledger: ['ledger'],
    };
    const prefixes = area ? (near[area] ?? [area]) : null;
    return [...d.catalog.commands.values()]
      .filter((c) => !ACT_DENY.test(c.name) && canRun(a, c.name))
      .filter((c) => !prefixes || prefixes.includes(c.name.split('.')[0] ?? ''))
      .slice(0, 80)
      .map((c) => {
        let schema: unknown;
        try {
          const js = z.toJSONSchema(c.input, { unrepresentable: 'any' }) as {
            properties?: Record<string, unknown>;
            required?: string[];
          };
          if (js.properties) delete js.properties['companyId'];
          if (js.required) js.required = js.required.filter((k) => k !== 'companyId');
          schema = js;
        } catch {
          schema = {};
        }
        return { name: c.name, summary: c.summary, schema };
      });
  };

  /** "Test connection" in Settings → AI: one tiny call through the company's provider. */
  app.post('/v1/ai/test', async (req, reply) => {
    const x = z
      .object({
        companyId: z.uuid(),
        kind: z.enum(PROVIDER_KINDS).optional(),
        model: z.string().max(100).optional(),
        baseUrl: z.string().max(500).nullable().optional(),
        apiKey: z.string().min(1).max(500).optional(),
      })
      .parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    // Owners set the AI provider; testing spends a call, so it is theirs too.
    if (!(await d.canAdminCompany(a, x.companyId)))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'the company owner tests the AI provider' });
    if (!testLimit(a.userId))
      return reply
        .code(429)
        .send({ error: 'rate_limited', message: 'a few tests a minute; try again shortly' });
    const started = Date.now();
    // A key typed in the form: test it as it is, before saving (nothing is stored).
    if (x.kind && x.apiKey) {
      try {
        const llm = factory({
          kind: x.kind,
          model: x.model || DEFAULT_MODELS[x.kind],
          apiKey: x.apiKey,
          ...(x.baseUrl ? { baseUrl: x.baseUrl } : {}),
          maxTokens: 20,
        });
        const c = await llm.complete({
          system: 'Reply with the single word OK.',
          prompt: 'ping',
          maxTokens: 20,
        });
        return { ok: true, model: c.model, ms: Date.now() - started };
      } catch (err) {
        return reply
          .code(502)
          .send({ error: 'ai_failed', message: redactAi((err as Error).message) });
      }
    }
    const out = await withLlm(a, x.companyId, 'ask', async (llm, meter) => {
      const c = await llm.complete({
        system: 'Reply with the single word OK.',
        prompt: 'ping',
        maxTokens: 20,
      });
      await meter({ model: c.model, inputTokens: c.inputTokens, outputTokens: c.outputTokens });
      return { ok: true, model: c.model, ms: Date.now() - started };
    });
    if (!out.ok) return reply.code(out.status).send(out.body);
    return out.value;
  });

  /** The assistant on every screen: ask, act (proposed, confirmed by the person) or build. */
  app.post('/v1/ai/assist', async (req, reply) => {
    const x = planInput
      .extend({
        screen: z
          .string()
          .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
          .optional(),
        record: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    const owner = Boolean(d.studio) && (await d.canAdminCompany(a, x.companyId));
    const out = await withLlm(a, x.companyId, 'ask', async (llm, meter) => {
      const intent = await routeIntent(llm, x.prompt, x.screen, meter);
      if (intent === 'build') {
        if (!owner)
          return {
            kind: 'unsupported' as const,
            reason: 'only the company owner changes screens and tables',
          };
        const snap = await snapshot();
        const o = await planFromPrompt(llm, x.prompt, snap, meter);
        if (o.kind !== 'question') return propose(a, x.prompt, o);
        return ask(a, x.companyId, x.prompt, llm, meter);
      }
      if (intent === 'act') {
        const specs = actionSpecs(a, x.screen);
        const names = new Set(specs.map((s) => s.name));
        const r = await actionFromPrompt(
          llm,
          x.prompt,
          { commands: specs, screen: x.screen, record: x.record },
          (command, input) => {
            if (!names.has(command)) return `unknown command ${command}`;
            const entry = d.catalog.commands.get(command);
            const parsed = entry?.input.safeParse({
              ...(typeof input === 'object' && input ? input : {}),
              companyId: x.companyId,
            });
            return parsed?.success
              ? null
              : (parsed?.error.issues ?? [])
                  .slice(0, 5)
                  .map((i) => `${i.path.join('.')}: ${i.message}`)
                  .join('; ') || 'invalid input';
          },
          meter,
        );
        if (!r.ok) return { kind: 'unsupported' as const, reason: r.reason };
        return { kind: 'action' as const, command: r.command, input: r.input, summary: r.summary };
      }
      return ask(a, x.companyId, x.prompt, llm, meter);
    });
    if (!out.ok) return reply.code(out.status).send(out.body);
    return out.value;
  });

  app.post('/v1/ai/chat', async (req, reply) => {
    const x = planInput.parse(req.body);
    const a = await person(req, reply, x.companyId);
    if (!a) return reply;
    const owner = Boolean(d.studio) && (await d.canAdminCompany(a, x.companyId));
    const snap = owner ? await snapshot() : null;
    const out = await withLlm(a, x.companyId, owner ? 'plan' : 'ask', async (llm, meter) => {
      if (snap) {
        const o = await planFromPrompt(llm, x.prompt, snap, meter);
        if (o.kind !== 'question') return propose(a, x.prompt, o);
      }
      return ask(a, x.companyId, x.prompt, llm, meter);
    });
    if (!out.ok) return reply.code(out.status).send(out.body);
    return out.value;
  });

  return { run: (a, companyId, fn) => withLlm(a, companyId, 'ask', fn) };
}
