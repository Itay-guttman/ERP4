import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { setBillingFetch } from './billing-providers.ts';

/** Platform billing through real webhooks: the edge cases a SaaS meets every month. */

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
const SECRET = 'pdl_ntfset_test_secret';
const calls: { url: string; body?: string }[] = [];
let n = 0;

const hook = async (event: Record<string, unknown>) => {
  const raw = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac('sha256', SECRET).update(`${ts}:${raw}`).digest('hex');
  return app.inject({
    method: 'POST',
    url: '/v1/billing/webhooks/paddle',
    headers: { 'content-type': 'application/json', 'paddle-signature': `ts=${ts};h1=${h1}` },
    payload: raw,
  });
};
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 29, 10, minutes)).toISOString();
const subEvent = (status: string, minutes: number, extra: Record<string, unknown> = {}) => ({
  event_id: `evt_${++n}`,
  event_type: 'subscription.updated',
  occurred_at: at(minutes),
  data: {
    id: 'sub_1',
    status,
    customer_id: 'ctm_1',
    items: [{ price: { id: 'pri_business' }, quantity: 8 }],
    current_billing_period: { starts_at: at(0), ends_at: '2026-12-29T10:00:00Z' },
    scheduled_change: null,
    ...extra,
  },
});
const headers = () => ({
  'x-erp4-user': seed.users.owner,
  'x-erp4-companies': seed.companies.il,
  'x-erp4-csrf': '1',
});
const sub = async () =>
  (
    await db.adminPool.query<{
      id: string;
      status: string;
      grace_until: Date | null;
      dispute_open: boolean;
      plan_id: string;
      seats: number;
      scheduled_plan_id: string | null;
    }>("select * from billing.subscription where provider_sub_id = 'sub_1'")
  ).rows[0];

beforeAll(async () => {
  process.env['ERP4_PLATFORM_BILLING'] = '1';
  process.env['ERP4_BILLING_PADDLE_WEBHOOK_SECRET'] = SECRET;
  process.env['ERP4_BILLING_PADDLE_API_KEY'] = 'pdl_test_key';
  setBillingFetch(async (url, init) => {
    calls.push({ url, ...(init.body ? { body: init.body } : {}) });
    return { status: 200, text: async () => '{"data":{}}' };
  });
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
    seed.users.owner,
  ]);
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
  for (const [id, rank, unit] of [
    ['starter', 1, '69'],
    ['business', 2, '99'],
  ] as const) {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/billing/plans',
      headers: headers(),
      payload: {
        id,
        name: id,
        interval: 'month',
        currency: 'ILS',
        pricing: {
          model: 'per_seat',
          base: id === 'starter' ? '390' : '1490',
          unit,
          included_seats: 5,
        },
        providerPrices: { paddle: `pri_${id}` },
        rank,
      },
    });
    expect(r.statusCode).toBe(200);
  }
});
afterAll(async () => {
  await app.close();
  await db.drop();
  delete process.env['ERP4_PLATFORM_BILLING'];
});

describe('platform billing (Paddle webhooks)', () => {
  it('refuses unsigned webhooks; stores a subscription once', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/billing/webhooks/paddle',
      headers: { 'content-type': 'application/json', 'paddle-signature': 'ts=1;h1=00' },
      payload: '{}',
    });
    expect(bad.statusCode).toBe(401);
    const e = subEvent('active', 1);
    expect((await hook(e)).statusCode).toBe(200);
    const again = await hook(e);
    expect(again.json()).toMatchObject({ duplicate: true });
    const s = await sub();
    expect(s).toMatchObject({ status: 'active', plan_id: 'business', seats: 8 });
  });

  it('a declined card: past due with grace, read-only after; payment recovers it', async () => {
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'transaction.payment_failed',
      occurred_at: at(2),
      data: {
        id: 'txn_1',
        subscription_id: 'sub_1',
        currency_code: 'ILS',
        details: { totals: { grand_total: '206200' } },
        payments: [{}],
      },
    });
    let s = await sub();
    expect(s?.status).toBe('past_due');
    expect(s?.grace_until && s.grace_until > new Date()).toBe(true);
    const ov = (
      await app.inject({ method: 'GET', url: '/v1/billing/overview', headers: headers() })
    ).json() as {
      pastDue: number;
      alerts: { kind: string }[];
    };
    expect(ov.pastDue).toBe(1);
    expect(ov.alerts.some((a) => a.kind === 'payment_failed')).toBe(true);
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'transaction.completed',
      occurred_at: at(3),
      data: {
        id: 'txn_1',
        subscription_id: 'sub_1',
        currency_code: 'ILS',
        details: { totals: { grand_total: '206200', tax: '31450' } },
      },
    });
    s = await sub();
    expect(s?.status).toBe('active');
    expect(s?.grace_until).toBeNull();
  });

  it('an older snapshot arriving late changes nothing', async () => {
    await hook(subEvent('paused', 0));
    expect((await sub())?.status).toBe('active');
  });

  it('refunds partly then fully; a chargeback makes access read-only until it is won', async () => {
    const inv = (
      await db.adminPool.query<{ id: string }>(
        "select id from billing.invoice where provider_invoice_id = 'txn_1'",
      )
    ).rows[0];
    const r = await app.inject({
      method: 'POST',
      url: '/v1/billing/refund',
      headers: headers(),
      payload: { invoiceId: inv?.id, amount: '500', reason: 'goodwill' },
    });
    expect(r.statusCode).toBe(200);
    expect(calls.at(-1)?.url).toContain('/adjustments');
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'adjustment.created',
      occurred_at: at(4),
      data: {
        id: 'adj_1',
        action: 'refund',
        status: 'approved',
        type: 'partial',
        transaction_id: 'txn_1',
        totals: { total: '50000' },
      },
    });
    let i = (
      await db.adminPool.query<{ status: string; refunded: string }>(
        "select status, refunded::text from billing.invoice where provider_invoice_id = 'txn_1'",
      )
    ).rows[0];
    expect(i).toEqual({ status: 'partially_refunded', refunded: '500.00' });
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'adjustment.created',
      occurred_at: at(5),
      data: { action: 'chargeback_warning', transaction_id: 'txn_1', subscription_id: 'sub_1' },
    });
    expect((await sub())?.dispute_open).toBe(true);
    const list = (
      await app.inject({ method: 'GET', url: '/v1/billing/subscriptions', headers: headers() })
    ).json() as {
      access: { access: string };
    }[];
    expect(list[0]?.access.access).toBe('read_only');
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'adjustment.created',
      occurred_at: at(6),
      data: { action: 'chargeback_reverse', transaction_id: 'txn_1', subscription_id: 'sub_1' },
    });
    expect((await sub())?.dispute_open).toBe(false);
    i = (
      await db.adminPool.query<{ status: string; refunded: string }>(
        "select status, refunded::text from billing.invoice where provider_invoice_id = 'txn_1'",
      )
    ).rows[0];
    expect(i?.status).toBe('partially_refunded');
  });

  it('upgrade calls the provider now (prorated); downgrade waits for the period end', async () => {
    const s = await sub();
    const down = await app.inject({
      method: 'POST',
      url: `/v1/billing/subscriptions/${s?.id}/change`,
      headers: headers(),
      payload: { planId: 'starter', seats: 8 },
    });
    expect(down.json()).toMatchObject({ kind: 'downgrade' });
    expect((await sub())?.scheduled_plan_id).toBe('starter');
    const before = calls.length;
    const up = await app.inject({
      method: 'POST',
      url: `/v1/billing/subscriptions/${s?.id}/change`,
      headers: headers(),
      payload: { planId: 'business', seats: 12 },
    });
    expect(up.json()).toMatchObject({ kind: 'upgrade' });
    expect(calls.length).toBe(before + 1);
    expect(calls.at(-1)?.body).toContain('prorated_immediately');
    // The provider confirms the new seats; the pending downgrade to another plan stays.
    await hook(subEvent('active', 7, { items: [{ price: { id: 'pri_business' }, quantity: 12 }] }));
    expect((await sub())?.seats).toBe(12);
  });

  it('cancel at period end keeps access until then', async () => {
    await hook(
      subEvent('active', 8, {
        scheduled_change: { action: 'cancel', effective_at: '2026-12-29T10:00:00Z' },
      }),
    );
    const list = (
      await app.inject({ method: 'GET', url: '/v1/billing/overview', headers: headers() })
    ).json() as {
      cancelingAtPeriodEnd: number;
    };
    expect(list.cancelingAtPeriodEnd).toBe(1);
  });

  it('only installation admins see billing', async () => {
    await db.adminPool.query('update core.app_user set install_admin = false where id = $1', [
      seed.users.owner,
    ]);
    const r = await app.inject({ method: 'GET', url: '/v1/billing/overview', headers: headers() });
    expect(r.statusCode).toBe(403);
    await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
      seed.users.owner,
    ]);
  });

  it('a refund delivered as created and updated counts once; a refund before its invoice is kept', async () => {
    for (const type of ['adjustment.created', 'adjustment.updated'])
      await hook({
        event_id: `evt_${++n}`,
        event_type: type,
        occurred_at: at(20),
        data: {
          id: 'adj_9',
          action: 'refund',
          status: 'approved',
          type: 'partial',
          transaction_id: 'txn_9',
          totals: { total: '10000' },
        },
      });
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'transaction.completed',
      occurred_at: at(21),
      data: {
        id: 'txn_9',
        subscription_id: 'sub_1',
        currency_code: 'ILS',
        details: { totals: { grand_total: '50000' } },
      },
    });
    const i = (
      await db.adminPool.query<{ status: string; refunded: string }>(
        "select status, refunded::text from billing.invoice where provider_invoice_id = 'txn_9'",
      )
    ).rows[0];
    expect(i).toEqual({ status: 'partially_refunded', refunded: '100.00' });
  });

  it('a late failure of an invoice already paid does not start dunning', async () => {
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'transaction.payment_failed',
      occurred_at: at(22),
      data: {
        id: 'txn_9',
        subscription_id: 'sub_1',
        currency_code: 'ILS',
        details: { totals: { grand_total: '50000' } },
        payments: [{}],
      },
    });
    expect((await sub())?.status).not.toBe('past_due');
  });

  it('a seat cut on the same plan survives renewal snapshots until it is applied', async () => {
    const s = await sub();
    await db.adminPool.query(
      "update billing.subscription set cancel_at_period_end = false, scheduled_plan_id = plan_id, scheduled_seats = 6, scheduled_at = now() + interval '1 day' where id = $1",
      [s?.id],
    );
    await hook(
      subEvent('active', 30, { items: [{ price: { id: 'pri_business' }, quantity: 12 }] }),
    );
    expect((await sub())?.scheduled_plan_id).toBe('business');
    await hook(subEvent('active', 31, { items: [{ price: { id: 'pri_business' }, quantity: 6 }] }));
    expect((await sub())?.scheduled_plan_id).toBeNull();
  });

  it('a lost chargeback keeps the account read-only until a person clears it', async () => {
    await hook({
      event_id: `evt_${++n}`,
      event_type: 'adjustment.created',
      occurred_at: at(32),
      data: { action: 'chargeback', transaction_id: 'txn_9', subscription_id: 'sub_1' },
    });
    const list = (
      await app.inject({ method: 'GET', url: '/v1/billing/subscriptions', headers: headers() })
    ).json() as {
      provider_sub_id: string;
      access: { access: string; reason: string };
    }[];
    expect(list.find((x) => x.provider_sub_id === 'sub_1')?.access).toEqual({
      access: 'read_only',
      reason: 'chargeback_lost',
    });
  });
});
