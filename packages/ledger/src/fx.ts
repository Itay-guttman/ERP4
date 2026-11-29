import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { post, reverse, roundTo, type PostedEntry, PostingError } from './post.ts';

/** Stores a rate (manual entry or an import adapter). Bank of Israel import is an adapter [VERIFY endpoint]. */
export async function saveRate(
  c: PoolClient,
  r: {
    date: string;
    from: string;
    to: string;
    type: 'spot' | 'average' | 'closing';
    rate: string;
    source: string;
  },
): Promise<void> {
  await c.query(
    `insert into ledger.fx_rate (rate_date, from_ccy, to_ccy, rate_type, rate, source) values ($1,$2,$3,$4,$5,$6)
     on conflict (rate_date, from_ccy, to_ccy, rate_type) do nothing`,
    [r.date, r.from, r.to, r.type, r.rate, r.source],
  );
}

/** Latest rate on or before a date. */
export async function rateOn(
  c: PoolClient,
  from: string,
  to: string,
  date: string,
  type = 'spot',
): Promise<{ value: string; date: string; source: string } | null> {
  const r = await c.query<{ rate: string; rate_date: Date; source: string }>(
    `select rate, rate_date, source from ledger.fx_rate
     where from_ccy = $1 and to_ccy = $2 and rate_type = $3 and rate_date <= $4::date
     order by rate_date desc limit 1`,
    [from, to, type, date],
  );
  const row = r.rows[0];
  return row
    ? {
        value: new Decimal(row.rate).toFixed(),
        date: row.rate_date.toISOString().slice(0, 10),
        source: row.source,
      }
    : null;
}

/**
 * Realized FX on settling a foreign-currency open item (spec 4.3 golden case).
 * Returns the functional-currency difference: positive = loss for a payable, gain for a receivable.
 */
export function realizedFx(opts: {
  itemFunctional: string; // functional amount booked at recognition
  settledFunctional: string; // functional amount actually paid/received
}): Decimal {
  return new Decimal(opts.settledFunctional).minus(opts.itemFunctional);
}

/**
 * Period-end revaluation of revaluable accounts in a foreign currency at the closing rate,
 * posted on the period end and auto-reversed on the next day (spec 4.3).
 */
export async function revalue(
  c: PoolClient,
  opts: { companyId: string; periodEnd: string; postedBy: string },
): Promise<{ entry: PostedEntry | null; reversal: PostedEntry | null }> {
  const s = await c.query<{ functional_currency: string; unrealized_fx_account_id: string | null }>(
    'select functional_currency, unrealized_fx_account_id from ledger.company_settings where company_id = $1',
    [opts.companyId],
  );
  const settings = s.rows[0];
  if (!settings?.unrealized_fx_account_id)
    throw new PostingError('no unrealized FX account is set');
  const fc = settings.functional_currency;
  const fm = await c.query<{ minor_units: number }>(
    'select minor_units from ledger.currency where code = $1',
    [fc],
  );
  const fMinor = fm.rows[0]?.minor_units ?? 2;
  const balances = await c.query<{ account_id: string; ccy: string; txn: string; func: string }>(
    `select l.account_id, l.txn_currency as ccy,
            sum(l.debit_txn - l.credit_txn) as txn, sum(l.debit_func - l.credit_func) as func
       from ledger.journal_line l
       join ledger.journal_entry e on e.id = l.entry_id
       join ledger.account a on a.id = l.account_id
      where l.company_id = $1 and a.revalue and l.txn_currency <> $2 and e.accounting_date <= $3::date
      group by l.account_id, l.txn_currency`,
    [opts.companyId, fc, opts.periodEnd],
  );
  const lines: Parameters<typeof post>[1]['lines'] = [];
  let net = new Decimal(0);
  for (const b of balances.rows) {
    const rate = await rateOn(c, b.ccy, fc, opts.periodEnd, 'closing');
    if (!rate) throw new PostingError(`no closing rate ${b.ccy}/${fc} on ${opts.periodEnd}`);
    const target = roundTo(new Decimal(b.txn).times(rate.value), fMinor);
    const adj = target.minus(b.func);
    if (adj.isZero()) continue;
    lines.push({
      accountId: b.account_id,
      side: adj.isPositive() ? 'debit' : 'credit',
      amount: '0',
      currency: b.ccy,
      rate: { value: rate.value, type: 'closing', source: rate.source, date: rate.date },
      functionalAmount: adj.abs().toFixed(),
      memo: `Revaluation ${b.ccy}`,
    });
    net = net.plus(adj);
  }
  if (!lines.length) return { entry: null, reversal: null };
  // Gains and losses can net to zero; then no unrealized-FX line is needed.
  if (!net.isZero())
    lines.push({
      accountId: settings.unrealized_fx_account_id,
      side: net.isPositive() ? 'credit' : 'debit',
      amount: net.abs().toFixed(),
      currency: fc,
      memo: 'Unrealized FX',
    });
  const entry = await post(
    c,
    {
      companyId: opts.companyId,
      operationKey: `reval:${opts.periodEnd}`,
      accountingDate: opts.periodEnd,
      source: { module: 'ledger', docType: 'revaluation', docId: opts.periodEnd },
      memo: 'Period-end FX revaluation',
      lines,
    },
    opts.postedBy,
  );
  const next = new Date(`${opts.periodEnd}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const reversal = await reverse(
    c,
    entry.id,
    {
      operationKey: `reval-rev:${opts.periodEnd}`,
      accountingDate: next.toISOString().slice(0, 10),
      memo: 'Auto-reversal of revaluation',
    },
    opts.postedBy,
  );
  return { entry, reversal };
}
