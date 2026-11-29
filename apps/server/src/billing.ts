import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { Decimal } from 'decimal.js';
import type { Deps } from './api-surface.ts';
import type { Pool, PoolClient as PgClient } from 'pg';
import { asApp } from './auth.ts';

/** Billing tables answer only here: the module sets app.billing for its own transactions (RLS). */
const asBilling = <T>(runtime: Pool, fn: (c: PgClient) => Promise<T>): Promise<T> =>
  asApp(runtime, async (c) => {
    await c.query("select set_config('app.billing', 'on', true)");
    return fn(c);
  });
import {
  access,
  changeKind,
  GRACE_DAYS,
  mrrOf,
  priceFor,
  type NormalizedEvent,
  type Pricing,
} from './billing-core.ts';
import {
  BillingError,
  cancel,
  changePlan,
  configured,
  createCheckout,
  eventMeta,
  minorDigits,
  normalize,
  PROVIDERS,
  refund,
  resume,
  verify,
  type ProviderName,
} from './billing-providers.ts';

/**
 * Platform billing: how ERP4 sells itself (only on the operator's installation:
 * ERP4_PLATFORM_BILLING=1, installation admins). Webhooks are the source of truth: each one is
 * verified, stored once (idempotent by the provider's event id), applied in order (an older
 * snapshot never overwrites a newer one) and logged. Edge cases handled:
 * - failed card: past_due, retries tracked, a grace period (ERP4_BILLING_GRACE_DAYS, default 14)
 *   with full access, then read-only until paid; recovery clears it;
 * - refunds (full and partial), chargebacks (read-only while open; lost ones refund the invoice);
 * - upgrades now with proration, downgrades and seat cuts at the end of the period;
 * - cancel at period end (access until then), undo cancellation, cancel now;
 * - trials and their end, pauses, incomplete first payments;
 * - prices: flat, per seat with included seats, graduated tiers, volume tiers, usage meters.
 */

export const billingEnabled = () => process.env['ERP4_PLATFORM_BILLING'] === '1';
export const activeProvider = (): ProviderName =>
  (process.env['ERP4_BILLING_PROVIDER'] as ProviderName | undefined) ?? 'paddle';

type Ev = Extract<NormalizedEvent, { kind: string }>;

async function alert(c: PoolClient, subId: string | null, kind: string, text: string) {
  await c.query('insert into billing.alert (subscription_id, kind, text) values ($1,$2,$3)', [
    subId,
    kind,
    text,
  ]);
}

/** An invoice's refunded amount is the sum of its refunds (recorded once each). */
async function recomputeRefunds(c: PoolClient, p: ProviderName, invoiceId: string) {
  await c.query(
    `update billing.invoice i set
       refunded = least(i.amount, r.total),
       status = case when r.total <= 0 then i.status when r.total >= i.amount then 'refunded' else 'partially_refunded' end,
       updated_at = now()
     from (select coalesce(sum(amount), 0) as total from billing.refund where provider = $1 and provider_invoice_id = $2) r
     where i.provider = $1 and i.provider_invoice_id = $2 and i.status <> 'failed' and r.total > 0`,
    [p, invoiceId],
  );
}

/** Applies one normalized event. Returns nothing; throws on a real failure (the provider retries). */
export async function applyEvent(
  c: PoolClient,
  p: ProviderName,
  e: Ev,
  at: string | null,
): Promise<void> {
  const subByProvider = async (id: string | null) =>
    id
      ? (
          await c.query<{ id: string; status: string; past_due_since: string | null }>(
            'select id, status, past_due_since from billing.subscription where provider = $1 and provider_sub_id = $2 for update',
            [p, id],
          )
        ).rows[0]
      : undefined;
  const subByInvoice = async (invoiceId: string | null) =>
    invoiceId
      ? (
          await c.query<{ id: string }>(
            'select subscription_id as id from billing.invoice where provider = $1 and provider_invoice_id = $2',
            [p, invoiceId],
          )
        ).rows[0]?.id
      : undefined;

  if (e.kind === 'subscription') {
    const s = e.sub;
    const cust = (
      await c.query<{ id: string }>(
        `insert into billing.customer (provider, provider_customer_id, email, name)
         values ($1,$2,$3,$4)
         on conflict (provider, provider_customer_id) do update set
           email = coalesce(excluded.email, billing.customer.email), name = coalesce(excluded.name, billing.customer.name)
         returning id`,
        [
          p,
          s.providerCustomerId || `unknown:${s.providerSubId}`,
          e.customer?.email ?? null,
          e.customer?.name ?? null,
        ],
      )
    ).rows[0]?.id as string;
    const plan = s.providerPrice
      ? ((
          await c.query<{ id: string }>(
            'select id from billing.plan where provider_prices ->> $1 = $2 limit 1',
            [p, s.providerPrice],
          )
        ).rows[0]?.id ?? null)
      : null;
    const prev = (
      await c.query<{
        id: string;
        status: string;
        last_event_at: string | null;
        past_due_since: string | null;
        scheduled_plan_id: string | null;
        scheduled_seats: number | null;
      }>(
        'select id, status, last_event_at, past_due_since, scheduled_plan_id, scheduled_seats from billing.subscription where provider = $1 and provider_sub_id = $2 for update',
        [p, s.providerSubId],
      )
    ).rows[0];
    // Out of order: a snapshot older than the one we have changes nothing.
    if (prev?.last_event_at && at && new Date(at) < new Date(prev.last_event_at)) return;
    const pastDue = s.status === 'past_due' || s.status === 'unpaid';
    const pastDueSince = pastDue ? (prev?.past_due_since ?? new Date().toISOString()) : null;
    const grace = pastDueSince
      ? new Date(new Date(pastDueSince).getTime() + GRACE_DAYS * 86_400_000).toISOString()
      : null;
    // A scheduled downgrade or seat cut stays until a snapshot shows it applied.
    const applied =
      prev?.scheduled_plan_id === plan &&
      (prev?.scheduled_seats === null || prev?.scheduled_seats === s.seats);
    const keepSchedule = Boolean(prev?.scheduled_plan_id) && !applied;
    const r = await c.query<{ id: string }>(
      `insert into billing.subscription (customer_id, provider, provider_sub_id, provider_item_id, plan_id, provider_price, status, seats,
         current_period_start, current_period_end, trial_end, cancel_at_period_end, canceled_at, ended_at, past_due_since, grace_until, last_event_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now())
       on conflict (provider, provider_sub_id) do update set
         provider_item_id = coalesce(excluded.provider_item_id, billing.subscription.provider_item_id),
         plan_id = coalesce(excluded.plan_id, billing.subscription.plan_id), provider_price = excluded.provider_price,
         status = excluded.status, seats = excluded.seats, current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end, trial_end = excluded.trial_end,
         cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at, ended_at = excluded.ended_at,
         past_due_since = excluded.past_due_since,
         grace_until = case when excluded.grace_until is null then null
                            else greatest(excluded.grace_until, billing.subscription.grace_until) end,
         scheduled_plan_id = case when $18 then billing.subscription.scheduled_plan_id else null end,
         scheduled_seats = case when $18 then billing.subscription.scheduled_seats else null end,
         scheduled_at = case when $18 then billing.subscription.scheduled_at else null end,
         last_event_at = coalesce(excluded.last_event_at, billing.subscription.last_event_at), updated_at = now()
       where billing.subscription.last_event_at is null or excluded.last_event_at is null
          or excluded.last_event_at >= billing.subscription.last_event_at
       returning id`,
      [
        cust,
        p,
        s.providerSubId,
        s.providerItemId ?? null,
        plan,
        s.providerPrice,
        s.status,
        s.seats,
        s.periodStart,
        s.periodEnd,
        s.trialEnd,
        s.cancelAtPeriodEnd,
        s.canceledAt,
        s.endedAt,
        pastDueSince,
        grace,
        at,
        Boolean(keepSchedule),
      ],
    );
    const id = r.rows[0]?.id as string;
    if (!id) return;
    if (!plan && s.providerPrice)
      await alert(
        c,
        id,
        'unknown_price',
        `price ${s.providerPrice} matches no plan; map it in Plans`,
      );
    if (prev && prev.status !== s.status) {
      if (s.status === 'canceled') await alert(c, id, 'canceled', 'subscription canceled');
      if (s.status === 'active' && prev.status === 'past_due')
        await c.query(
          "update billing.alert set resolved_at = now() where subscription_id = $1 and kind = 'payment_failed' and resolved_at is null",
          [id],
        );
    }
    return;
  }

  if (e.kind === 'payment_succeeded') {
    const sub = await subByProvider(e.providerSubId);
    await c.query(
      `insert into billing.invoice (subscription_id, provider, provider_invoice_id, status, amount, tax, currency, paid_at, billing_reason, updated_at)
       values ($1,$2,$3,'paid',$4,$5,$6, coalesce($7::timestamptz, now()), $8, now())
       on conflict (provider, provider_invoice_id) do update set status = case when billing.invoice.status in ('refunded','partially_refunded') then billing.invoice.status else 'paid' end,
         amount = excluded.amount, tax = excluded.tax, currency = excluded.currency, paid_at = coalesce(billing.invoice.paid_at, excluded.paid_at),
         next_retry_at = null, subscription_id = coalesce(billing.invoice.subscription_id, excluded.subscription_id), updated_at = now()`,
      [sub?.id ?? null, p, e.invoiceId, e.amount, e.tax, e.currency, at, e.reason ?? null],
    );
    if (e.chargeRef)
      await c.query(
        'update billing.invoice set charge_ref = $3 where provider = $1 and provider_invoice_id = $2',
        [p, e.invoiceId, e.chargeRef],
      );
    await recomputeRefunds(c, p, e.invoiceId);
    const otherFailed = sub
      ? (
          await c.query(
            "select 1 from billing.invoice where subscription_id = $1 and status = 'failed' and provider_invoice_id <> $2 limit 1",
            [sub.id, e.invoiceId],
          )
        ).rowCount
      : 0;
    if (sub && !otherFailed) {
      // Paid, and nothing else is failing: dunning is over.
      await c.query(
        `update billing.subscription set past_due_since = null, grace_until = null,
           status = case when status in ('past_due', 'unpaid', 'incomplete') then 'active' else status end, updated_at = now()
         where id = $1`,
        [sub.id],
      );
      await c.query(
        "update billing.alert set resolved_at = now() where subscription_id = $1 and kind = 'payment_failed' and resolved_at is null",
        [sub.id],
      );
    }
    return;
  }

  if (e.kind === 'payment_failed') {
    const sub = await subByProvider(e.providerSubId);
    await c.query(
      `insert into billing.invoice (subscription_id, provider, provider_invoice_id, status, amount, currency, attempt_count, next_retry_at, updated_at)
       values ($1,$2,$3,'failed',$4,$5,$6,$7, now())
       on conflict (provider, provider_invoice_id) do update set
         status = case when billing.invoice.status in ('paid', 'refunded', 'partially_refunded') then billing.invoice.status else 'failed' end,
         attempt_count = greatest(billing.invoice.attempt_count, excluded.attempt_count),
         next_retry_at = excluded.next_retry_at, updated_at = now()`,
      [sub?.id ?? null, p, e.invoiceId, e.amount, e.currency, e.attempt, e.nextRetryAt],
    );
    const paid = (
      await c.query(
        "select 1 from billing.invoice where provider = $1 and provider_invoice_id = $2 and status in ('paid','refunded','partially_refunded')",
        [p, e.invoiceId],
      )
    ).rowCount;
    if (sub && !paid) {
      await c.query(
        `update billing.subscription set
           past_due_since = coalesce(past_due_since, now()),
           grace_until = coalesce(grace_until, now() + make_interval(days => $2)),
           status = case when status in ('active', 'trialing') then 'past_due' else status end, updated_at = now()
         where id = $1`,
        [sub.id, GRACE_DAYS],
      );
      await alert(
        c,
        sub.id,
        'payment_failed',
        `payment failed (attempt ${e.attempt}, ${e.amount} ${e.currency})${e.nextRetryAt ? `, next try ${e.nextRetryAt.slice(0, 10)}` : ''}`,
      );
    }
    return;
  }

  if (e.kind === 'refund') {
    // One row per provider refund (Paddle adjustment id; Stripe charge, Polar order: their
    // running total), so a refund delivered twice or as created+updated counts once.
    await c.query(
      `insert into billing.refund (provider, refund_key, provider_invoice_id, amount) values ($1,$2,$3,$4)
       on conflict (provider, refund_key) do update set amount = excluded.amount, provider_invoice_id = excluded.provider_invoice_id`,
      [p, e.refundKey, e.invoiceId, e.amount],
    );
    await recomputeRefunds(c, p, e.invoiceId);
    return;
  }

  if (e.kind === 'dispute_opened' || e.kind === 'dispute_closed') {
    const subId =
      (await subByProvider(e.providerSubId))?.id ??
      (await subByInvoice(e.invoiceId)) ??
      (e.chargeRef
        ? (
            await c.query<{ id: string }>(
              'select subscription_id as id from billing.invoice where provider = $1 and charge_ref = $2 limit 1',
              [p, e.chargeRef],
            )
          ).rows[0]?.id
        : undefined);
    if (!subId) {
      await alert(
        c,
        null,
        'dispute',
        `a dispute arrived that matches no subscription (${e.invoiceId ?? 'no invoice'})`,
      );
      return;
    }
    const open = e.kind === 'dispute_opened';
    await c.query(
      open
        ? 'update billing.subscription set dispute_count = dispute_count + 1, dispute_open = true, updated_at = now() where id = $1'
        : `update billing.subscription set dispute_count = greatest(0, dispute_count - 1),
             dispute_open = dispute_count - 1 > 0, dispute_lost = dispute_lost or $2, updated_at = now() where id = $1`,
      open ? [subId] : [subId, !e.won],
    );
    await alert(
      c,
      subId,
      'dispute',
      open
        ? 'chargeback opened: access is read-only until it closes'
        : e.won
          ? 'chargeback won'
          : 'chargeback lost: the account stays read-only until you clear it (resolve after settling with the customer)',
    );
    if (!open && !e.won && e.invoiceId)
      await c.query(
        "update billing.invoice set status = 'refunded', refunded = amount, updated_at = now() where provider = $1 and provider_invoice_id = $2",
        [p, e.invoiceId],
      );
    return;
  }

  if (e.kind === 'trial_ending') {
    const sub = await subByProvider(e.providerSubId);
    if (sub) await alert(c, sub.id, 'trial_ending', `trial ends ${e.at?.slice(0, 10) ?? 'soon'}`);
  }
}

export function registerBilling(deps: Deps): void {
  const { app, runtime } = deps;

  // ---- Webhooks: raw body (signatures cover the exact bytes) ----
  void app.register(async (inst) => {
    inst.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 1_000_000 },
      (_r, body, done) => done(null, body),
    );
    inst.post<{ Params: { provider: string } }>(
      '/v1/billing/webhooks/:provider',
      async (req, reply) => {
        const p = req.params.provider as ProviderName;
        if (!billingEnabled() || !PROVIDERS.includes(p))
          return reply.code(404).send({ error: 'not_found' });
        const raw = String(req.body ?? '');
        if (!verify(p, raw, req.headers)) return reply.code(401).send({ error: 'bad_signature' });
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return reply.code(400).send({ error: 'bad_json' });
        }
        const meta = eventMeta(p, body, req.headers);
        if (!meta.id) return reply.code(400).send({ error: 'no_event_id' });
        try {
          // One transaction: the event row is claimed (locked) while it is applied, so the same
          // event delivered twice at once is applied once; a processed one is acknowledged.
          const fresh = await asBilling(runtime, async (c) => {
            const row = (
              await c.query<{ id: string }>(
                `insert into billing.event (provider, provider_event_id, type, occurred_at, payload) values ($1,$2,$3,$4,$5)
                 on conflict (provider, provider_event_id) do update set received_at = now()
                   where billing.event.processed_at is null
                 returning id`,
                [p, meta.id, meta.type, meta.at, body],
              )
            ).rows[0];
            if (!row) return false;
            for (const e of normalize(p, body))
              if (e.kind !== 'ignored') await applyEvent(c, p, e, meta.at);
            await c.query(
              'update billing.event set processed_at = now(), error = null where id = $1',
              [row.id],
            );
            return true;
          });
          return fresh ? { ok: true } : { ok: true, duplicate: true };
        } catch (err) {
          await asBilling(runtime, (c) =>
            c.query(
              `insert into billing.event (provider, provider_event_id, type, occurred_at, payload, error) values ($1,$2,$3,$4,$5,$6)
               on conflict (provider, provider_event_id) do update set error = excluded.error`,
              [p, meta.id, meta.type, meta.at, body, String((err as Error).message).slice(0, 500)],
            ),
          ).catch(() => undefined);
          // A failure here is ours: the provider will deliver it again.
          return reply.code(500).send({ error: 'processing_failed' });
        }
      },
    );
  });

  // ---- The operator's billing console (installation admins) ----
  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!billingEnabled()) {
      void reply
        .code(404)
        .send({ error: 'not_found', message: 'platform billing is off (ERP4_PLATFORM_BILLING=1)' });
      return null;
    }
    const a = await deps.actorOf(req, reply);
    if (!a) return null;
    if (a.agent) {
      void reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    const ok = (
      await asApp(runtime, (c) =>
        c.query<{ ok: boolean }>('select core.auth_is_owner($1) as ok', [a.userId]),
      )
    ).rows[0]?.ok;
    if (!ok) {
      void reply.code(403).send({ error: 'forbidden', message: 'installation admins only' });
      return null;
    }
    return a;
  };
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    asBilling(runtime, (c) => c.query<T>(sql, params)).then((r) => r.rows);

  app.get('/v1/billing/status', async () => ({
    enabled: billingEnabled(),
    provider: activeProvider(),
    configured: Object.fromEntries(PROVIDERS.map((p) => [p, configured(p)])),
  }));

  app.get('/v1/billing/overview', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const subs = await q<{
      status: string;
      seats: number;
      interval: 'month' | 'year' | null;
      currency: string | null;
      pricing: Pricing | null;
      current_period_end: string | null;
      cancel_at_period_end: boolean;
      ended_at: string | null;
      grace_until: string | null;
      dispute_open: boolean;
    }>(
      `select s.status, s.seats, p.interval, p.currency, p.pricing, s.current_period_end, s.cancel_at_period_end, s.ended_at, s.grace_until, s.dispute_open
         from billing.subscription s left join billing.plan p on p.id = s.plan_id`,
    );
    const mrr: Record<string, string> = {};
    for (const s of subs) {
      if (!s.pricing || !s.interval || !s.currency) continue;
      if (!['active', 'trialing', 'past_due'].includes(s.status) || s.status === 'trialing')
        continue;
      const v = mrrOf(s.pricing, s.interval, s.seats);
      mrr[s.currency] = new Decimal(mrr[s.currency] ?? 0).plus(v).toFixed(minorDigits(s.currency));
    }
    const count = (f: (s: (typeof subs)[number]) => boolean) => subs.filter(f).length;
    const churn = await q<{ n: string }>(
      "select count(*)::text as n from billing.subscription where status = 'canceled' and coalesce(ended_at, canceled_at) > now() - interval '30 days'",
    );
    return {
      mrr,
      active: count((s) => s.status === 'active'),
      trialing: count((s) => s.status === 'trialing'),
      pastDue: count((s) => s.status === 'past_due' || s.status === 'unpaid'),
      readOnly: count((s) => access(s).access === 'read_only'),
      cancelingAtPeriodEnd: count((s) => s.cancel_at_period_end && s.status !== 'canceled'),
      disputes: count((s) => s.dispute_open),
      churned30d: Number(churn[0]?.n ?? 0),
      alerts: await q(
        'select id, subscription_id, kind, text, created_at from billing.alert where resolved_at is null order by created_at desc limit 50',
      ),
    };
  });

  app.get('/v1/billing/subscriptions', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const rows = await q<Record<string, unknown> & { status: string }>(
      `select s.*, c.email, c.name as customer_name, p.name as plan_name, p.currency, p.interval, p.pricing
         from billing.subscription s join billing.customer c on c.id = s.customer_id left join billing.plan p on p.id = s.plan_id
        order by s.updated_at desc limit 500`,
    );
    return rows.map((r) => ({
      ...r,
      access: access(r as never),
      price: r['pricing']
        ? priceFor(r['pricing'] as Pricing, Number(r['seats'] ?? 1)).toFixed(
            minorDigits(r['currency']),
          )
        : null,
    }));
  });

  app.get('/v1/billing/invoices', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    return q('select * from billing.invoice order by created_at desc limit 500');
  });
  app.get('/v1/billing/events', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    return q(
      'select id, provider, provider_event_id, type, occurred_at, received_at, processed_at, error from billing.event order by id desc limit 200',
    );
  });
  app.get('/v1/billing/plans', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    return q('select * from billing.plan order by rank, id');
  });

  const amount = z.string().regex(/^\d{1,9}(\.\d{1,4})?$/);
  const tier = z.object({
    up_to: z.number().int().positive().nullable(),
    unit: amount,
    flat: amount.optional(),
  });
  const pricing = z.object({
    model: z.enum(['flat', 'per_seat', 'tiered', 'volume']),
    base: amount.optional(),
    unit: amount.optional(),
    included_seats: z.number().int().min(0).optional(),
    tiers: z.array(tier).max(20).optional(),
    usage: z
      .array(
        z.object({
          meter: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/),
          included: z.number().min(0),
          unit: amount,
        }),
      )
      .max(10)
      .optional(),
  });
  app.post('/v1/billing/plans', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const x = z
      .object({
        id: z.string().regex(/^[a-z][a-z0-9_-]{1,40}$/),
        name: z.string().min(1).max(80),
        interval: z.enum(['month', 'year']),
        currency: z.string().regex(/^[A-Z]{3}$/),
        pricing,
        providerPrices: z
          .partialRecord(z.enum(['paddle', 'polar', 'stripe']), z.string().max(120))
          .default({}),
        features: z
          .array(z.string().regex(/^[a-z*][a-z0-9_.*-]{0,60}$/))
          .max(100)
          .default([]),
        limits: z.record(z.string(), z.number()).default({}),
        trialDays: z.number().int().min(0).max(90).default(0),
        rank: z.number().int().min(0).max(1000).default(0),
        active: z.boolean().default(true),
      })
      .parse(req.body);
    // Tiers must climb; the last one is open-ended.
    if (x.pricing.tiers?.length) {
      const ups = x.pricing.tiers.map((t) => t.up_to);
      const ordered = ups.every(
        (u, i) => i === 0 || u === null || (ups[i - 1] !== null && u > (ups[i - 1] as number)),
      );
      if (!ordered || ups.slice(0, -1).includes(null))
        return reply.code(400).send({
          error: 'invalid',
          message: 'tiers must climb, and only the last may be open-ended',
        });
    }
    await q(
      `insert into billing.plan (id, name, interval, currency, pricing, provider_prices, features, limits, trial_days, rank, active)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set name = excluded.name, interval = excluded.interval, currency = excluded.currency,
         pricing = excluded.pricing, provider_prices = excluded.provider_prices, features = excluded.features,
         limits = excluded.limits, trial_days = excluded.trial_days, rank = excluded.rank, active = excluded.active`,
      [
        x.id,
        x.name,
        x.interval,
        x.currency,
        x.pricing,
        x.providerPrices,
        x.features,
        x.limits,
        x.trialDays,
        x.rank,
        x.active,
      ],
    );
    return {
      id: x.id,
      example: {
        seats1: priceFor(x.pricing, 1).toFixed(minorDigits(x.currency)),
        seats10: priceFor(x.pricing, 10).toFixed(minorDigits(x.currency)),
      },
    };
  });

  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof BillingError)
      return reply.code(502).send({ error: 'provider', message: err.message });
    throw err;
  };

  app.post('/v1/billing/checkout', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const x = z
      .object({
        planId: z.string(),
        seats: z.number().int().min(1).max(100_000).default(1),
        email: z.email().optional(),
      })
      .parse(req.body);
    const plan = (
      await q<{ provider_prices: Record<string, string>; trial_days: number }>(
        'select provider_prices, trial_days from billing.plan where id = $1 and active',
        [x.planId],
      )
    )[0];
    const p = activeProvider();
    const price = plan?.provider_prices[p];
    if (!price)
      return reply.code(422).send({ error: 'rejected', message: `the plan has no ${p} price` });
    const base = (process.env['ERP4_PUBLIC_URL'] ?? 'http://localhost:5173').replace(/\/$/, '');
    try {
      const url = await createCheckout(p, {
        price,
        seats: x.seats,
        ...(x.email ? { email: x.email } : {}),
        trialDays: plan.trial_days,
        successUrl: `${base}/?billing=success`,
        cancelUrl: `${base}/?billing=canceled`,
        ref: `${x.planId}:${Date.now()}`,
      });
      return { url };
    } catch (err) {
      return fail(reply, err);
    }
  });

  const subOf = async (id: string) =>
    (
      await q<{
        id: string;
        provider: ProviderName;
        provider_sub_id: string;
        provider_item_id: string | null;
        plan_id: string | null;
        seats: number;
        current_period_end: string | null;
      }>(
        'select id, provider, provider_sub_id, provider_item_id, plan_id, seats, current_period_end from billing.subscription where id = $1',
        [id],
      )
    )[0];

  app.post<{ Params: { id: string } }>(
    '/v1/billing/subscriptions/:id/cancel',
    async (req, reply) => {
      if (!(await admin(req, reply))) return reply;
      const x = z.object({ now: z.boolean().default(false) }).parse(req.body ?? {});
      const s = await subOf(z.uuid().parse(req.params.id));
      if (!s) return reply.code(404).send({ error: 'not_found' });
      try {
        await cancel(s.provider, s.provider_sub_id, x.now);
        await q(
          'update billing.subscription set scheduled_plan_id = null, scheduled_seats = null, scheduled_at = null where id = $1',
          [s.id],
        );
        return { ok: true, effective: x.now ? 'now' : s.current_period_end };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/billing/subscriptions/:id/resume',
    async (req, reply) => {
      if (!(await admin(req, reply))) return reply;
      const s = await subOf(z.uuid().parse(req.params.id));
      if (!s) return reply.code(404).send({ error: 'not_found' });
      try {
        await resume(s.provider, s.provider_sub_id);
        await q(
          'update billing.subscription set scheduled_plan_id = null, scheduled_seats = null, scheduled_at = null where id = $1',
          [s.id],
        );
        return { ok: true };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  /** Upgrade or more seats: now, prorated. Downgrade or fewer seats: at the end of the period. */
  app.post<{ Params: { id: string } }>(
    '/v1/billing/subscriptions/:id/change',
    async (req, reply) => {
      if (!(await admin(req, reply))) return reply;
      const x = z
        .object({ planId: z.string(), seats: z.number().int().min(1).max(100_000) })
        .parse(req.body);
      const s = await subOf(z.uuid().parse(req.params.id));
      if (!s) return reply.code(404).send({ error: 'not_found' });
      const plans = await q<{
        id: string;
        rank: number;
        pricing: Pricing;
        provider_prices: Record<string, string>;
      }>(
        'select id, rank, pricing, provider_prices from billing.plan where id = any ($1::text[])',
        [[x.planId, s.plan_id ?? '']],
      );
      const to = plans.find((p) => p.id === x.planId);
      const from = plans.find((p) => p.id === s.plan_id);
      const price = to?.provider_prices[s.provider];
      if (!to || !price)
        return reply
          .code(422)
          .send({ error: 'rejected', message: `the plan has no ${s.provider} price` });
      const kind = from
        ? changeKind(
            { rank: from.rank, price: priceFor(from.pricing, s.seats) },
            { rank: to.rank, price: priceFor(to.pricing, x.seats) },
          )
        : 'upgrade';
      if (kind === 'same') return { ok: true, kind };
      if (kind === 'downgrade') {
        await q(
          `update billing.subscription set scheduled_plan_id = $2, scheduled_seats = $3,
             scheduled_at = greatest(now(), coalesce(current_period_end, now()) - interval '2 hours'), updated_at = now()
           where id = $1`,
          [s.id, x.planId, x.seats],
        );
        return { ok: true, kind, at: s.current_period_end };
      }
      try {
        await q(
          'update billing.subscription set scheduled_plan_id = null, scheduled_seats = null, scheduled_at = null where id = $1',
          [s.id],
        );
        await changePlan(s.provider, {
          subId: s.provider_sub_id,
          itemId: s.provider_item_id,
          price,
          seats: x.seats,
          prorate: true,
        });
        return { ok: true, kind };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/billing/subscriptions/:id/grace',
    async (req, reply) => {
      if (!(await admin(req, reply))) return reply;
      const x = z.object({ days: z.number().int().min(1).max(60) }).parse(req.body);
      await q(
        "update billing.subscription set grace_until = greatest(coalesce(grace_until, now()), now()) + make_interval(days => $2), updated_at = now() where id = $1 and status in ('past_due','unpaid')",
        [z.uuid().parse(req.params.id), x.days],
      );
      return { ok: true };
    },
  );

  app.post('/v1/billing/refund', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const x = z
      .object({
        invoiceId: z.uuid(),
        amount: amount.optional(),
        reason: z.string().min(1).max(200),
      })
      .parse(req.body);
    const inv = (
      await q<{
        provider: ProviderName;
        provider_invoice_id: string;
        amount: string;
        refunded: string;
        status: string;
        currency: string | null;
      }>(
        'select provider, provider_invoice_id, amount::text, refunded::text, status, currency from billing.invoice where id = $1',
        [x.invoiceId],
      )
    )[0];
    if (!inv) return reply.code(404).send({ error: 'not_found' });
    if (inv.status !== 'paid' && inv.status !== 'partially_refunded')
      return reply
        .code(422)
        .send({ error: 'rejected', message: 'only paid invoices are refunded' });
    // No more decimals than the currency has (a yen refund of 499.6 is not rounded to 500).
    if (x.amount && new Decimal(x.amount).decimalPlaces() > minorDigits(inv.currency, inv.provider))
      return reply.code(422).send({
        error: 'rejected',
        message: `${inv.currency ?? 'this currency'} has ${minorDigits(inv.currency, inv.provider)} decimals`,
      });
    if (x.amount && new Decimal(x.amount).gt(new Decimal(inv.amount).minus(inv.refunded)))
      return reply
        .code(422)
        .send({ error: 'rejected', message: 'more than what is left to refund' });
    try {
      // The refund shows on the invoice when the provider's webhook confirms it.
      await refund(inv.provider, {
        invoiceId: inv.provider_invoice_id,
        ...(x.amount ? { amount: x.amount } : {}),
        currency: inv.currency,
        reason: x.reason,
      });
      return { ok: true, pending: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/v1/billing/alerts/:id/resolve', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return reply.code(400).send({ error: 'invalid' });
    await q('update billing.alert set resolved_at = now() where id = $1', [id]);
    // Resolving a lost-chargeback alert clears the restriction (settled with the customer).
    await q(
      "update billing.subscription s set dispute_lost = false from billing.alert a where a.id = $1 and a.kind = 'dispute' and s.id = a.subscription_id",
      [id],
    );
    return { ok: true };
  });

  /** What a customer may use now (the license server reads this). */
  app.get<{ Params: { id: string } }>('/v1/billing/access/:id', async (req, reply) => {
    if (!(await admin(req, reply))) return reply;
    const s = (
      await q<Record<string, unknown>>(
        `select s.*, p.features, p.limits from billing.subscription s left join billing.plan p on p.id = s.plan_id
        where s.customer_id = $1 order by (s.status in ('active','trialing','past_due')) desc, s.updated_at desc limit 1`,
        [z.uuid().parse(req.params.id)],
      )
    )[0];
    if (!s) return { access: 'read_only', reason: 'no_subscription', features: [], limits: {} };
    return {
      ...access(s as never),
      features: s['features'] ?? [],
      limits: s['limits'] ?? {},
      plan: s['plan_id'],
    };
  });
}

/** Applies downgrades and seat cuts whose time has come (every 10 minutes). */
export function startBillingWorker(deps: Pick<Deps, 'runtime'>): () => void {
  if (!billingEnabled()) return () => undefined;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const due = (
        await asBilling(deps.runtime, (c) =>
          c.query<{
            id: string;
            provider: ProviderName;
            provider_sub_id: string;
            provider_item_id: string | null;
            seats: number;
            scheduled_seats: number | null;
            price: string | null;
          }>(
            `update billing.subscription s set scheduled_at = now() + interval '30 minutes'
               from billing.plan p
              where p.id = s.scheduled_plan_id and s.id in (
                select id from billing.subscription where scheduled_at <= now() and status in ('active','trialing','past_due')
                 order by scheduled_at limit 50 for update skip locked)
              returning s.id, s.provider, s.provider_sub_id, s.provider_item_id, s.seats, s.scheduled_seats, p.provider_prices ->> s.provider as price`,
          ),
        )
      ).rows;
      for (const s of due) {
        try {
          if (!s.price) throw new BillingError('the plan has no price at this provider');
          await changePlan(s.provider, {
            subId: s.provider_sub_id,
            itemId: s.provider_item_id,
            price: s.price,
            seats: s.scheduled_seats ?? s.seats,
            prorate: false,
          });
          await asBilling(deps.runtime, (c) =>
            c.query('update billing.subscription set scheduled_at = null where id = $1', [s.id]),
          );
        } catch (err) {
          await asBilling(deps.runtime, async (c) => {
            await c.query(
              "update billing.subscription set scheduled_at = now() + interval '1 hour' where id = $1",
              [s.id],
            );
            await alert(
              c,
              s.id,
              'schedule_failed',
              `scheduled plan change failed: ${String((err as Error).message).slice(0, 300)}`,
            );
          });
        }
      }
    } finally {
      busy = false;
    }
  };
  const t = setInterval(() => void tick().catch(() => undefined), 600_000);
  t.unref();
  return () => clearInterval(t);
}
