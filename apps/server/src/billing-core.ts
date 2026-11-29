import { Decimal } from 'decimal.js';

/**
 * Platform billing, the parts with no I/O: prices, the subscription state machine, and what a
 * customer may use. Providers (Paddle, Polar, Stripe) translate their webhooks into
 * NormalizedEvent; everything after that is the same for all of them.
 */

// ---------------- Prices ----------------

export interface Tier {
  up_to: number | null;
  unit: string;
  flat?: string | undefined;
}
export interface Pricing {
  model: 'flat' | 'per_seat' | 'tiered' | 'volume';
  base?: string | undefined;
  unit?: string | undefined;
  included_seats?: number | undefined;
  tiers?: Tier[] | undefined;
  usage?: { meter: string; included: number; unit: string }[] | undefined;
}

/**
 * The price of one period:
 * - flat: base;
 * - per_seat: base + unit × seats beyond the included ones;
 * - tiered (graduated): each tier prices the seats inside it;
 * - volume: all seats at the tier the total falls into;
 * plus usage beyond what is included, per meter.
 */
export function priceFor(p: Pricing, seats: number, usage: Record<string, number> = {}): Decimal {
  let total = new Decimal(p.base ?? 0);
  const n = Math.max(0, Math.trunc(seats));
  if (p.model === 'per_seat') {
    total = total.plus(new Decimal(p.unit ?? 0).times(Math.max(0, n - (p.included_seats ?? 0))));
  } else if (p.model === 'tiered') {
    let from = 0;
    for (const t of p.tiers ?? []) {
      if (n <= from) break;
      const to = t.up_to === null ? n : Math.min(n, t.up_to);
      const inTier = Math.max(0, to - from);
      if (inTier > 0) total = total.plus(new Decimal(t.unit).times(inTier)).plus(t.flat ?? 0);
      if (t.up_to === null) break;
      from = t.up_to;
    }
  } else if (p.model === 'volume') {
    const t = (p.tiers ?? []).find((x) => x.up_to === null || n <= x.up_to);
    if (t) total = total.plus(new Decimal(t.unit).times(n)).plus(t.flat ?? 0);
  }
  for (const u of p.usage ?? []) {
    const over = Math.max(0, (usage[u.meter] ?? 0) - u.included);
    total = total.plus(new Decimal(u.unit).times(over));
  }
  return total.toDecimalPlaces(2);
}

/** Monthly recurring revenue of one subscription (yearly plans divided by 12). */
export const mrrOf = (p: Pricing, interval: 'month' | 'year', seats: number) =>
  interval === 'year' ? priceFor(p, seats).div(12).toDecimalPlaces(2) : priceFor(p, seats);

/** An upgrade happens now (prorated); a downgrade waits for the end of the period. */
export function changeKind(
  from: { rank: number; price: Decimal },
  to: { rank: number; price: Decimal },
): 'upgrade' | 'downgrade' | 'same' {
  if (to.rank > from.rank || (to.rank === from.rank && to.price.gt(from.price))) return 'upgrade';
  if (to.rank < from.rank || to.price.lt(from.price)) return 'downgrade';
  return 'same';
}

// ---------------- Events ----------------

export type SubStatus =
  'trialing' | 'active' | 'past_due' | 'paused' | 'canceled' | 'incomplete' | 'unpaid';

export interface SubSnapshot {
  providerSubId: string;
  providerCustomerId: string;
  providerPrice: string | null;
  providerItemId?: string | null;
  status: SubStatus;
  seats: number;
  periodStart: string | null;
  periodEnd: string | null;
  trialEnd: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  endedAt: string | null;
}

export type NormalizedEvent =
  | {
      kind: 'subscription';
      sub: SubSnapshot;
      customer?: { email?: string; name?: string; country?: string };
    }
  | {
      kind: 'payment_succeeded';
      providerSubId: string | null;
      invoiceId: string;
      amount: string;
      tax: string;
      currency: string;
      reason?: string;
      /** Stripe: the charge or payment intent (disputes point at it). */
      chargeRef?: string | null;
    }
  | {
      kind: 'payment_failed';
      providerSubId: string | null;
      invoiceId: string;
      amount: string;
      currency: string;
      attempt: number;
      nextRetryAt: string | null;
    }
  | { kind: 'refund'; invoiceId: string; refundKey: string; amount: string; full: boolean }
  | {
      kind: 'dispute_opened';
      invoiceId: string | null;
      providerSubId: string | null;
      chargeRef?: string | null;
    }
  | {
      kind: 'dispute_closed';
      invoiceId: string | null;
      providerSubId: string | null;
      chargeRef?: string | null;
      won: boolean;
    }
  | { kind: 'trial_ending'; providerSubId: string; at: string | null }
  | { kind: 'ignored' };

// ---------------- Who may use what ----------------

export interface SubState {
  status: SubStatus | string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  ended_at: string | null;
  grace_until: string | null;
  dispute_open: boolean;
  dispute_count?: number;
  dispute_lost?: boolean;
}

/**
 * Access follows the industry norm, and data is never locked (ADR-0002):
 * - trialing, active: full;
 * - past_due: full during the grace period (dunning), then read-only;
 * - unpaid, incomplete: read-only;
 * - paused: read-only;
 * - canceled: full until the paid period ends, then read-only;
 * - an open dispute (chargeback): read-only until it closes.
 */
export function access(
  s: SubState,
  now = new Date(),
): { access: 'full' | 'read_only'; reason: string } {
  if (s.dispute_open || (s.dispute_count ?? 0) > 0)
    return { access: 'read_only', reason: 'dispute' };
  if (s.dispute_lost) return { access: 'read_only', reason: 'chargeback_lost' };
  switch (s.status) {
    case 'trialing':
    case 'active':
      return { access: 'full', reason: s.status };
    case 'past_due':
      return s.grace_until && new Date(s.grace_until) > now
        ? { access: 'full', reason: 'grace' }
        : { access: 'read_only', reason: 'past_due' };
    case 'canceled': {
      const end = s.ended_at ?? s.current_period_end;
      return end && new Date(end) > now
        ? { access: 'full', reason: 'canceled_until_period_end' }
        : { access: 'read_only', reason: 'canceled' };
    }
    default:
      return { access: 'read_only', reason: s.status };
  }
}

export const GRACE_DAYS = Number(process.env['ERP4_BILLING_GRACE_DAYS'] ?? 14);
