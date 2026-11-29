import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { access, changeKind, priceFor } from './billing-core.ts';
import {
  form,
  money,
  toMinor,
  verifyPaddle,
  verifyPolar,
  verifyStripe,
} from './billing-providers.ts';
import { Decimal } from 'decimal.js';

const body = '{"a":1}';
const now = Date.now();
const ts = Math.floor(now / 1000);

describe('webhook signatures', () => {
  it('Paddle: ts:body HMAC; stale or forged refused', () => {
    const h1 = createHmac('sha256', 'pdl_sec').update(`${ts}:${body}`).digest('hex');
    expect(verifyPaddle(body, { 'paddle-signature': `ts=${ts};h1=${h1}` }, 'pdl_sec', now)).toBe(
      true,
    );
    expect(
      verifyPaddle(`${body} `, { 'paddle-signature': `ts=${ts};h1=${h1}` }, 'pdl_sec', now),
    ).toBe(false);
    expect(
      verifyPaddle(body, { 'paddle-signature': `ts=${ts - 3600};h1=${h1}` }, 'pdl_sec', now),
    ).toBe(false);
  });
  it('Stripe: t.body HMAC, any v1', () => {
    const v1 = createHmac('sha256', 'whsec_x').update(`${ts}.${body}`).digest('hex');
    expect(
      verifyStripe(body, { 'stripe-signature': `t=${ts},v1=deadbeef,v1=${v1}` }, 'whsec_x', now),
    ).toBe(true);
    expect(verifyStripe(body, { 'stripe-signature': `t=${ts},v1=deadbeef` }, 'whsec_x', now)).toBe(
      false,
    );
  });
  it('Polar: Standard Webhooks with either key form', () => {
    const key = Buffer.from('polar-secret-bytes-123456');
    const secret = `whsec_${key.toString('base64')}`;
    const sig = createHmac('sha256', key).update(`msg_1.${ts}.${body}`).digest('base64');
    const headers = {
      'webhook-id': 'msg_1',
      'webhook-timestamp': String(ts),
      'webhook-signature': `v1,${sig}`,
    };
    expect(verifyPolar(body, headers, secret, now)).toBe(true);
    // Older Polar secrets: the whole secret string is the key.
    const old = createHmac('sha256', Buffer.from(secret))
      .update(`msg_1.${ts}.${body}`)
      .digest('base64');
    expect(verifyPolar(body, { ...headers, 'webhook-signature': `v1,${old}` }, secret, now)).toBe(
      true,
    );
    expect(verifyPolar(body, { ...headers, 'webhook-signature': 'v1,AAAA' }, secret, now)).toBe(
      false,
    );
  });
  it('Stripe form encoding of nested values', () => {
    expect(form({ line_items: { 0: { price: 'p_1', quantity: 2 } }, mode: 'subscription' })).toBe(
      'line_items%5B0%5D%5Bprice%5D=p_1&line_items%5B0%5D%5Bquantity%5D=2&mode=subscription',
    );
  });
});

describe('prices', () => {
  it('flat, per seat with included seats, graduated and volume tiers, usage', () => {
    expect(priceFor({ model: 'flat', base: '390' }, 3).toFixed(2)).toBe('390.00');
    expect(
      priceFor({ model: 'per_seat', base: '390', unit: '69', included_seats: 5 }, 8).toFixed(2),
    ).toBe('597.00');
    const tiers = [
      { up_to: 10, unit: '100' },
      { up_to: 50, unit: '80' },
      { up_to: null, unit: '60' },
    ];
    // 10×100 + 40×80 + 10×60
    expect(priceFor({ model: 'tiered', tiers }, 60).toFixed(2)).toBe('4800.00');
    // all 60 at the last tier
    expect(priceFor({ model: 'volume', tiers }, 60).toFixed(2)).toBe('3600.00');
    expect(
      priceFor(
        {
          model: 'flat',
          base: '100',
          usage: [{ meter: 'ai_credits', included: 1000, unit: '0.02' }],
        },
        1,
        {
          ai_credits: 1500,
        },
      ).toFixed(2),
    ).toBe('110.00');
  });
  it('upgrade now, downgrade later', () => {
    expect(
      changeKind({ rank: 1, price: new Decimal(100) }, { rank: 2, price: new Decimal(50) }),
    ).toBe('upgrade');
    expect(
      changeKind({ rank: 2, price: new Decimal(100) }, { rank: 2, price: new Decimal(80) }),
    ).toBe('downgrade');
    expect(
      changeKind({ rank: 2, price: new Decimal(100) }, { rank: 2, price: new Decimal(100) }),
    ).toBe('same');
  });
});

describe('access (data is never locked)', () => {
  const base = {
    status: 'active',
    current_period_end: null,
    cancel_at_period_end: false,
    ended_at: null,
    grace_until: null,
    dispute_open: false,
  };
  const later = new Date(Date.now() + 86_400_000).toISOString();
  const earlier = new Date(Date.now() - 86_400_000).toISOString();
  it('past due: full in grace, read-only after', () => {
    expect(access({ ...base, status: 'past_due', grace_until: later }).access).toBe('full');
    expect(access({ ...base, status: 'past_due', grace_until: earlier }).access).toBe('read_only');
  });
  it('canceled: until the paid period ends', () => {
    expect(access({ ...base, status: 'canceled', current_period_end: later }).access).toBe('full');
    expect(access({ ...base, status: 'canceled', current_period_end: earlier }).access).toBe(
      'read_only',
    );
  });
  it('a chargeback makes it read-only', () => {
    expect(access({ ...base, dispute_open: true })).toEqual({
      access: 'read_only',
      reason: 'dispute',
    });
  });
});

describe('amounts in minor units', () => {
  it('reads and writes 2-, 0- and 3-decimal currencies', () => {
    expect(money(1999, 'USD')).toBe('19.99');
    expect(money(500, 'JPY')).toBe('500');
    expect(money(12345, 'KWD')).toBe('12.345');
    expect(money('5000', 'ils')).toBe('50.00');
    expect(toMinor('19.99', 'USD')).toBe(1999);
    expect(toMinor('500', 'JPY')).toBe(500);
    expect(toMinor('12.345', 'BHD')).toBe(12345);
    expect(toMinor('0.1', undefined)).toBe(10);
    // Stripe keeps ISK at two decimals; ISO (Paddle, Polar) has none.
    expect(money(150000, 'ISK', 'stripe')).toBe('1500.00');
    expect(money(1500, 'ISK')).toBe('1500');
    expect(toMinor('1500', 'ISK', 'stripe')).toBe(150000);
  });
});
