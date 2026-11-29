import { createHmac, timingSafeEqual } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { NormalizedEvent, SubSnapshot, SubStatus } from './billing-core.ts';

/**
 * Paddle Billing, Polar and Stripe behind one interface: verify the webhook signature, turn the
 * event into NormalizedEvent(s), and call the provider for checkout, plan changes, cancellation
 * and refunds. Keys come from the environment (never the database):
 *   ERP4_BILLING_<PADDLE|POLAR|STRIPE>_API_KEY, ..._WEBHOOK_SECRET, ..._SANDBOX=1
 * API shapes follow each provider's public docs; points not yet tested against a live sandbox are
 * marked [VERIFY].
 */

export type ProviderName = 'paddle' | 'polar' | 'stripe';
export const PROVIDERS: ProviderName[] = ['paddle', 'polar', 'stripe'];

type Headers = Record<string, string | string[] | undefined>;
const h = (headers: Headers, k: string) => {
  const v = headers[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};
const env = (p: ProviderName, k: string) => process.env[`ERP4_BILLING_${p.toUpperCase()}_${k}`];
export const configured = (p: ProviderName) => Boolean(env(p, 'WEBHOOK_SECRET'));
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const fresh = (seconds: number, now: number) => Math.abs(now / 1000 - seconds) <= 300;

// ---------------- Signatures ----------------

/** Paddle: `Paddle-Signature: ts=…;h1=…`, HMAC-SHA256 of `ts:body`. */
export function verifyPaddle(raw: string, headers: Headers, secret: string, now = Date.now()) {
  const sig = h(headers, 'paddle-signature') ?? '';
  const parts = sig.split(';').map((p) => p.split('=') as [string, string]);
  const ts = Number(parts.find(([k]) => k === 'ts')?.[1]);
  const given = parts.filter(([k]) => k === 'h1').map(([, v]) => v ?? '');
  if (!ts || !given.length || !fresh(ts, now)) return false;
  const want = createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex');
  return given.some((g) => safeEq(want, g));
}

/** Stripe: `Stripe-Signature: t=…,v1=…`, HMAC-SHA256 of `t.body` (any v1 may match). */
export function verifyStripe(raw: string, headers: Headers, secret: string, now = Date.now()) {
  const sig = h(headers, 'stripe-signature') ?? '';
  const items = sig.split(',').map((p) => p.split('=') as [string, string]);
  const t = Number(items.find(([k]) => k === 't')?.[1]);
  if (!t || !fresh(t, now)) return false;
  const want = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return items.some(([k, v]) => k === 'v1' && safeEq(want, v));
}

/**
 * Polar: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<b64>`),
 * HMAC-SHA256 of `id.timestamp.body`. Polar's key depends on when the secret was made: newer
 * secrets are Standard Webhooks keys (base64 after `whsec_`), older ones use the whole secret's
 * bytes. Both are tried, as Polar's own SDKs do. [VERIFY with a live sandbox secret]
 */
export function verifyPolar(raw: string, headers: Headers, secret: string, now = Date.now()) {
  const id = h(headers, 'webhook-id');
  const ts = Number(h(headers, 'webhook-timestamp'));
  const sig = h(headers, 'webhook-signature') ?? '';
  if (!id || !ts || !fresh(ts, now)) return false;
  const keys = [Buffer.from(secret, 'utf8')];
  if (secret.startsWith('whsec_')) {
    try {
      keys.unshift(Buffer.from(secret.slice(6), 'base64'));
    } catch {
      /* not base64: the raw key is tried */
    }
  }
  const given = sig
    .split(' ')
    .map((s) => s.split(','))
    .filter(([v]) => v === 'v1')
    .map(([, s]) => s ?? '');
  return keys.some((k) => {
    const want = createHmac('sha256', k).update(`${id}.${ts}.${raw}`).digest('base64');
    return given.some((g) => safeEq(want, g));
  });
}

export function verify(p: ProviderName, raw: string, headers: Headers): boolean {
  const secret = env(p, 'WEBHOOK_SECRET');
  if (!secret) return false;
  if (p === 'paddle') return verifyPaddle(raw, headers, secret);
  if (p === 'stripe') return verifyStripe(raw, headers, secret);
  return verifyPolar(raw, headers, secret);
}

/** The event's own id (for idempotency) and time (for ordering). */
export function eventMeta(
  p: ProviderName,
  body: Record<string, unknown>,
  headers: Headers,
): { id: string; type: string; at: string | null } {
  if (p === 'paddle')
    return {
      id: String(body['event_id'] ?? ''),
      type: String(body['event_type'] ?? ''),
      at: (body['occurred_at'] as string) ?? null,
    };
  if (p === 'stripe')
    return {
      id: String(body['id'] ?? ''),
      type: String(body['type'] ?? ''),
      at: body['created'] ? new Date(Number(body['created']) * 1000).toISOString() : null,
    };
  return {
    id: String(h(headers, 'webhook-id') ?? ''),
    type: String(body['type'] ?? ''),
    at: (body['timestamp'] as string) ?? null,
  };
}

// ---------------- Normalizing ----------------

const iso = (v: unknown): string | null =>
  v === null || v === undefined || v === ''
    ? null
    : typeof v === 'number'
      ? new Date(v * 1000).toISOString()
      : String(v);
/**
 * How many decimals a currency's minor unit has (ISO 4217): most have 2, the yen and won have 0,
 * Gulf dinars have 3. Providers send amounts in minor units.
 */
const ZERO_DECIMALS = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
const THREE_DECIMALS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
/** Where a provider differs from ISO 4217. [VERIFY against each provider's currency list] */
const PROVIDER_DIGITS: Partial<Record<ProviderName, Record<string, number>>> = {
  // Stripe keeps ISK (and HUF) at two decimals for backwards compatibility; MGA has none.
  stripe: { ISK: 2, HUF: 2, MGA: 0 },
};
export const minorDigits = (currency: unknown, provider?: ProviderName): number => {
  const c = String(currency ?? '').toUpperCase();
  const own = provider ? PROVIDER_DIGITS[provider]?.[c] : undefined;
  if (own !== undefined) return own;
  return ZERO_DECIMALS.has(c) ? 0 : THREE_DECIMALS.has(c) ? 3 : 2;
};
/** Minor units → a decimal string in major units, e.g. (1999, 'USD') → '19.99', (500, 'JPY') → '500'. */
export const money = (minor: unknown, currency?: unknown, provider?: ProviderName) => {
  const n = minorDigits(currency, provider);
  return new Decimal(String(minor ?? 0) || '0').div(new Decimal(10).pow(n)).toFixed(n);
};
/** Major units → minor units, e.g. ('19.99', 'USD') → 1999. */
export const toMinor = (major: string, currency?: unknown, provider?: ProviderName) =>
  new Decimal(major)
    .times(new Decimal(10).pow(minorDigits(currency, provider)))
    .toDecimalPlaces(0)
    .toNumber();
type O = Record<string, unknown>;
const o = (v: unknown): O => (v && typeof v === 'object' ? (v as O) : {});

const STRIPE_STATUS: Record<string, SubStatus> = {
  trialing: 'trialing',
  active: 'active',
  past_due: 'past_due',
  unpaid: 'unpaid',
  canceled: 'canceled',
  incomplete: 'incomplete',
  incomplete_expired: 'canceled',
  paused: 'paused',
};

export function normalize(p: ProviderName, body: O): NormalizedEvent[] {
  const type = String(body['event_type'] ?? body['type'] ?? '');
  const d = o(p === 'stripe' ? o(body['data'])['object'] : body['data']);

  if (p === 'paddle') {
    if (type.startsWith('subscription.')) {
      const item = o((d['items'] as unknown[] | undefined)?.[0]);
      const period = o(d['current_billing_period']);
      const sched = o(d['scheduled_change']);
      const status = String(d['status'] ?? 'active');
      const sub: SubSnapshot = {
        providerSubId: String(d['id']),
        providerCustomerId: String(d['customer_id'] ?? ''),
        providerPrice: (o(item['price'])['id'] as string) ?? null,
        status: (['trialing', 'active', 'past_due', 'paused', 'canceled'].includes(status)
          ? status
          : 'active') as SubStatus,
        seats: Number(item['quantity'] ?? 1),
        periodStart: iso(period['starts_at']),
        periodEnd: iso(period['ends_at']),
        trialEnd: iso(o(item['trial_dates'])['ends_at']),
        cancelAtPeriodEnd: sched['action'] === 'cancel',
        canceledAt: iso(d['canceled_at']),
        endedAt: status === 'canceled' ? iso(d['canceled_at']) : null,
      };
      return [{ kind: 'subscription', sub }];
    }
    if (type === 'transaction.completed' || type === 'transaction.paid') {
      const totals = o(o(d['details'])['totals']);
      const ccyPaddle = String(d['currency_code'] ?? totals['currency_code'] ?? 'USD');
      return [
        {
          kind: 'payment_succeeded',
          providerSubId: (d['subscription_id'] as string) ?? null,
          invoiceId: String(d['id']),
          amount: money(totals['grand_total'] ?? totals['total'], ccyPaddle),
          tax: money(totals['tax'], ccyPaddle),
          currency: ccyPaddle,
          reason: String(d['origin'] ?? ''),
        },
      ];
    }
    if (type === 'transaction.payment_failed' || type === 'transaction.past_due') {
      const totals = o(o(d['details'])['totals']);
      return [
        {
          kind: 'payment_failed',
          providerSubId: (d['subscription_id'] as string) ?? null,
          invoiceId: String(d['id']),
          amount: money(totals['grand_total'] ?? totals['total'], d['currency_code']),
          currency: String(d['currency_code'] ?? 'USD'),
          attempt: (d['payments'] as unknown[] | undefined)?.length ?? 1,
          nextRetryAt: null,
        },
      ];
    }
    if (type === 'adjustment.created' || type === 'adjustment.updated') {
      const action = String(d['action'] ?? '');
      const tx = String(d['transaction_id'] ?? '');
      // Only approved refunds move money back. [VERIFY status values]
      if (action === 'refund' && d['status'] === 'approved')
        return [
          {
            kind: 'refund',
            invoiceId: tx,
            refundKey: String(d['id'] ?? tx),
            amount: money(
              o(d['totals'])['total'],
              d['currency_code'] ?? o(d['totals'])['currency_code'],
            ),
            full: d['type'] === 'full',
          },
        ];
      if (action === 'chargeback_warning')
        return [
          {
            kind: 'dispute_opened',
            invoiceId: tx,
            providerSubId: (d['subscription_id'] as string) ?? null,
          },
        ];
      // Paddle's chargeback is the final, lost one. [VERIFY]
      if (action === 'chargeback')
        return [
          {
            kind: 'dispute_closed',
            invoiceId: tx,
            providerSubId: (d['subscription_id'] as string) ?? null,
            won: false,
          },
        ];
      if (action === 'chargeback_reverse')
        return [
          {
            kind: 'dispute_closed',
            invoiceId: tx,
            providerSubId: (d['subscription_id'] as string) ?? null,
            won: true,
          },
        ];
    }
    return [{ kind: 'ignored' }];
  }

  if (p === 'stripe') {
    if (type.startsWith('customer.subscription.')) {
      if (type === 'customer.subscription.trial_will_end')
        return [{ kind: 'trial_ending', providerSubId: String(d['id']), at: iso(d['trial_end']) }];
      const item = o((o(d['items'])['data'] as unknown[] | undefined)?.[0]);
      const sub: SubSnapshot = {
        providerSubId: String(d['id']),
        providerCustomerId: String(d['customer'] ?? ''),
        providerPrice: (o(item['price'])['id'] as string) ?? null,
        providerItemId: (item['id'] as string) ?? null,
        status: STRIPE_STATUS[String(d['status'])] ?? 'active',
        seats: Number(item['quantity'] ?? 1),
        // Newer API versions keep the period on the item.
        periodStart: iso(d['current_period_start'] ?? item['current_period_start']),
        periodEnd: iso(d['current_period_end'] ?? item['current_period_end']),
        trialEnd: iso(d['trial_end']),
        cancelAtPeriodEnd: Boolean(d['cancel_at_period_end']),
        canceledAt: iso(d['canceled_at']),
        endedAt: iso(d['ended_at']),
      };
      return [{ kind: 'subscription', sub }];
    }
    const subOf = (inv: O) =>
      ((inv['subscription'] as string) ??
        (o(o(inv['parent'])['subscription_details'])['subscription'] as string) ??
        null) as string | null;
    if (type === 'invoice.paid')
      return [
        {
          kind: 'payment_succeeded',
          providerSubId: subOf(d),
          invoiceId: String(d['id']),
          amount: money(d['amount_paid'], d['currency'], 'stripe'),
          tax: money(d['tax'] ?? d['total_taxes'] ?? 0, d['currency'], 'stripe'),
          currency: String(d['currency'] ?? 'usd').toUpperCase(),
          reason: String(d['billing_reason'] ?? ''),
          chargeRef: ((d['charge'] as string) ?? (d['payment_intent'] as string) ?? null) as
            string | null,
        },
      ];
    if (type === 'invoice.payment_failed')
      return [
        {
          kind: 'payment_failed',
          providerSubId: subOf(d),
          invoiceId: String(d['id']),
          amount: money(d['amount_due'], d['currency'], 'stripe'),
          currency: String(d['currency'] ?? 'usd').toUpperCase(),
          attempt: Number(d['attempt_count'] ?? 1),
          nextRetryAt: iso(d['next_payment_attempt']),
        },
      ];
    if (type === 'charge.refunded') {
      const refunded = Number(d['amount_refunded'] ?? 0);
      return [
        {
          kind: 'refund',
          invoiceId: String(d['invoice'] ?? ''),
          refundKey: `charge:${String(d['id'])}`,
          amount: money(refunded, d['currency'], 'stripe'),
          full: refunded >= Number(d['amount'] ?? 0),
        },
      ];
    }
    if (type === 'charge.dispute.created')
      return [
        {
          kind: 'dispute_opened',
          invoiceId: null,
          providerSubId: null,
          chargeRef: ((d['charge'] as string) ?? (d['payment_intent'] as string) ?? null) as
            string | null,
        },
      ];
    if (type === 'charge.dispute.closed')
      return [
        {
          kind: 'dispute_closed',
          invoiceId: null,
          providerSubId: null,
          chargeRef: ((d['charge'] as string) ?? (d['payment_intent'] as string) ?? null) as
            string | null,
          won: d['status'] === 'won',
        },
      ];
    return [{ kind: 'ignored' }];
  }

  // Polar
  if (type.startsWith('subscription.')) {
    const status = String(d['status'] ?? 'active');
    const sub: SubSnapshot = {
      providerSubId: String(d['id']),
      providerCustomerId: String(d['customer_id'] ?? o(d['customer'])['id'] ?? ''),
      providerPrice: (d['product_id'] as string) ?? null,
      status: (STRIPE_STATUS[status] ?? 'active') as SubStatus,
      seats: Number(d['seats'] ?? 1),
      periodStart: iso(d['current_period_start']),
      periodEnd: iso(d['current_period_end']),
      trialEnd: iso(d['trial_end']),
      cancelAtPeriodEnd: Boolean(d['cancel_at_period_end']),
      canceledAt: iso(d['canceled_at']),
      endedAt: iso(d['ended_at']),
    };
    const c = o(d['customer']);
    return [
      {
        kind: 'subscription',
        sub,
        customer: {
          ...(c['email'] ? { email: String(c['email']) } : {}),
          ...(c['name'] ? { name: String(c['name']) } : {}),
        },
      },
    ];
  }
  if (type === 'order.paid')
    return [
      {
        kind: 'payment_succeeded',
        providerSubId: (d['subscription_id'] as string) ?? null,
        invoiceId: String(d['id']),
        amount: money(d['total_amount'] ?? d['amount'], d['currency']),
        tax: money(d['tax_amount'] ?? 0, d['currency']),
        currency: String(d['currency'] ?? 'usd').toUpperCase(),
        reason: String(d['billing_reason'] ?? ''),
      },
    ];
  if (type === 'order.refunded')
    return [
      {
        kind: 'refund',
        invoiceId: String(d['id']),
        refundKey: `order:${String(d['id'])}`,
        amount: money(d['refunded_amount'] ?? d['total_amount'], d['currency']),
        full: d['status'] === 'refunded',
      },
    ];
  return [{ kind: 'ignored' }];
}

// ---------------- Calls to the provider ----------------

const base = (p: ProviderName) => {
  const sandbox = env(p, 'SANDBOX') === '1';
  if (p === 'paddle') return sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
  if (p === 'polar') return sandbox ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh';
  return 'https://api.stripe.com';
};

type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; text: () => Promise<string> }>;
let fetcher: Fetch = (url, init) => fetch(url, init);
/** Tests stand in for the provider. */
export const setBillingFetch = (f: Fetch) => {
  fetcher = f;
};

async function call(p: ProviderName, method: string, path: string, body?: Record<string, unknown>) {
  const key = env(p, 'API_KEY');
  if (!key)
    throw new BillingError(`the ${p} API key is not set (ERP4_BILLING_${p.toUpperCase()}_API_KEY)`);
  const stripe = p === 'stripe';
  const r = await fetcher(`${base(p)}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'content-type': stripe ? 'application/x-www-form-urlencoded' : 'application/json',
      // The webhook fields read above follow this version. [VERIFY before going live]
      ...(stripe ? { 'stripe-version': '2024-06-20' } : {}),
    },
    ...(body ? { body: stripe ? form(body) : JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (r.status >= 300) throw new BillingError(`${p} answered ${r.status}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as O) : {};
}

/** Stripe's form encoding of nested objects: a[b][0][c]=v. */
export function form(x: Record<string, unknown>, prefix = ''): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(x)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') out.push(form(v as Record<string, unknown>, key));
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out.filter(Boolean).join('&');
}

export class BillingError extends Error {}

/** A hosted checkout page for a plan. */
export async function createCheckout(
  p: ProviderName,
  x: {
    price: string;
    seats: number;
    email?: string;
    trialDays?: number;
    successUrl: string;
    cancelUrl: string;
    ref: string;
  },
): Promise<string> {
  if (p === 'paddle') {
    // Paddle opens its checkout on the default payment link set in Paddle. [VERIFY]
    const r = await call(p, 'POST', '/transactions', {
      items: [{ price_id: x.price, quantity: x.seats }],
      custom_data: { erp4_ref: x.ref },
      collection_mode: 'automatic',
    });
    const url = o(o(r['data'])['checkout'])['url'];
    if (!url)
      throw new BillingError(
        'Paddle returned no checkout link (set a default payment link in Paddle)',
      );
    return String(url);
  }
  if (p === 'polar') {
    const r = await call(p, 'POST', '/v1/checkouts/', {
      products: [x.price],
      ...(x.email ? { customer_email: x.email } : {}),
      success_url: x.successUrl,
      metadata: { erp4_ref: x.ref },
    });
    return String(r['url']);
  }
  const r = await call(p, 'POST', '/v1/checkout/sessions', {
    mode: 'subscription',
    line_items: { 0: { price: x.price, quantity: x.seats } },
    success_url: x.successUrl,
    cancel_url: x.cancelUrl,
    client_reference_id: x.ref,
    ...(x.email ? { customer_email: x.email } : {}),
    ...(x.trialDays ? { subscription_data: { trial_period_days: x.trialDays } } : {}),
    allow_promotion_codes: 'true',
  });
  return String(r['url']);
}

/** Cancel at the end of the period (default) or now. */
export async function cancel(p: ProviderName, subId: string, now: boolean): Promise<void> {
  if (p === 'paddle')
    await call(p, 'POST', `/subscriptions/${encodeURIComponent(subId)}/cancel`, {
      effective_from: now ? 'immediately' : 'next_billing_period',
    });
  else if (p === 'polar') {
    if (now) await call(p, 'DELETE', `/v1/subscriptions/${encodeURIComponent(subId)}`);
    else
      await call(p, 'PATCH', `/v1/subscriptions/${encodeURIComponent(subId)}`, {
        cancel_at_period_end: true,
      });
  } else if (now) await call(p, 'DELETE', `/v1/subscriptions/${encodeURIComponent(subId)}`);
  else
    await call(p, 'POST', `/v1/subscriptions/${encodeURIComponent(subId)}`, {
      cancel_at_period_end: 'true',
    });
}

/** Undo a cancellation at period end (the customer changed their mind). */
export async function resume(p: ProviderName, subId: string): Promise<void> {
  if (p === 'paddle')
    await call(p, 'PATCH', `/subscriptions/${encodeURIComponent(subId)}`, {
      scheduled_change: null,
    });
  else if (p === 'polar')
    await call(p, 'PATCH', `/v1/subscriptions/${encodeURIComponent(subId)}`, {
      cancel_at_period_end: false,
    });
  else
    await call(p, 'POST', `/v1/subscriptions/${encodeURIComponent(subId)}`, {
      cancel_at_period_end: 'false',
    });
}

/** Change plan or seats: prorated now (upgrade) or without proration (applied at period end). */
export async function changePlan(
  p: ProviderName,
  x: { subId: string; itemId: string | null; price: string; seats: number; prorate: boolean },
): Promise<void> {
  if (p === 'paddle')
    await call(p, 'PATCH', `/subscriptions/${encodeURIComponent(x.subId)}`, {
      items: [{ price_id: x.price, quantity: x.seats }],
      proration_billing_mode: x.prorate ? 'prorated_immediately' : 'full_next_billing_period',
    });
  else if (p === 'polar')
    await call(p, 'PATCH', `/v1/subscriptions/${encodeURIComponent(x.subId)}`, {
      product_id: x.price,
      proration_behavior: x.prorate ? 'invoice' : 'prorate', // [VERIFY]
    });
  else {
    // Without the item id Stripe would add a second plan and bill both.
    if (!x.itemId)
      throw new BillingError(
        'the Stripe subscription item is not known yet; try again after its next webhook',
      );
    await call(p, 'POST', `/v1/subscriptions/${encodeURIComponent(x.subId)}`, {
      items: { 0: { id: x.itemId, price: x.price, quantity: x.seats } },
      proration_behavior: x.prorate ? 'create_prorations' : 'none',
    });
  }
}

/** Refund an invoice in full or in part (amount in major units). */
export async function refund(
  p: ProviderName,
  x: { invoiceId: string; amount?: string; currency?: string | null; reason: string },
): Promise<void> {
  if (p === 'paddle')
    await call(p, 'POST', '/adjustments', {
      action: 'refund',
      transaction_id: x.invoiceId,
      reason: x.reason,
      type: x.amount ? 'partial' : 'full', // partial needs items [VERIFY]
    });
  else if (p === 'polar')
    await call(p, 'POST', '/v1/refunds/', {
      order_id: x.invoiceId,
      reason: 'customer_request',
      comment: x.reason,
      ...(x.amount ? { amount: toMinor(x.amount, x.currency) } : {}),
    });
  else {
    const inv = await call(p, 'GET', `/v1/invoices/${encodeURIComponent(x.invoiceId)}`);
    const pi =
      inv['payment_intent'] ??
      o(o((o(inv['payments'])['data'] as unknown[] | undefined)?.[0])['payment'])['payment_intent'];
    if (!pi) throw new BillingError('this invoice has no payment to refund');
    await call(p, 'POST', '/v1/refunds', {
      payment_intent: String(pi),
      ...(x.amount ? { amount: toMinor(x.amount, x.currency, 'stripe') } : {}),
      metadata: { reason: x.reason },
    });
  }
}
