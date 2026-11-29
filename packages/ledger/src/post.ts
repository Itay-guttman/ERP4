import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { canonicalJson } from '@erp4/kernel';

// Amounts up to 20 digits times rates with 10 decimals: keep enough precision to round once.
Decimal.set({ precision: 40 });

/**
 * The only way money enters the books (docs/invariants.md invariant 1, ADR-0005).
 * Call inside a command transaction (withSession), so RLS, audit and outbox share it.
 */

const DEC = /^\d{1,14}(\.\d{1,6})?$/;
const amount = z.string().regex(DEC, 'positive decimal string, up to 6 places');

export const postingRequest = z.object({
  companyId: z.uuid(),
  operationKey: z.string().min(1).max(200),
  accountingDate: z.iso.date(),
  source: z.object({
    module: z.string().min(1).max(60),
    docType: z.string().min(1).max(60),
    docId: z.string().min(1).max(200),
    revision: z.number().int().min(1).default(1),
  }),
  memo: z.string().max(500).optional(),
  reversalOfId: z.uuid().optional(),
  lines: z
    .array(
      z.object({
        accountId: z.uuid(),
        side: z.enum(['debit', 'credit']),
        amount,
        currency: z.string().regex(/^[A-Z]{3}$/),
        /** Required when currency differs from the company's functional currency. */
        rate: z
          .object({
            value: z.string().regex(/^\d{1,10}(\.\d{1,10})?$/),
            type: z.enum(['spot', 'average', 'historical', 'budget', 'closing']),
            source: z.string().min(1).max(60),
            date: z.iso.date(),
          })
          .optional(),
        /** Functional amount fixed by the caller (settlement and revaluation lines). */
        functionalAmount: amount.optional(),
        dimensions: z.record(z.string(), z.string()).optional(),
        partner: z
          .object({ type: z.enum(['customer', 'vendor', 'employee']), id: z.uuid() })
          .optional(),
        taxCode: z.string().max(40).optional(),
        memo: z.string().max(500).optional(),
      }),
    )
    .min(2)
    .max(1000),
});

export type PostingRequest = z.input<typeof postingRequest>;

type InLine = z.infer<typeof postingRequest>['lines'][number];
interface PreparedLine extends Omit<InLine, 'rate'> {
  txn: Decimal;
  func: Decimal;
  rate: { value: string; type: string; source: string; date: string };
}

export interface PostedEntry {
  id: string;
  entryNo: number;
  replayed: boolean;
}

export class PostingError extends Error {}

interface Settings {
  functional_currency: string;
  rounding_account_id: string | null;
}

/** Rounds to a currency's minor units, half up (ADR-0004). */
export function roundTo(value: Decimal, minorUnits: number): Decimal {
  return value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
}

async function minorUnits(c: PoolClient, ccy: string): Promise<number> {
  const r = await c.query<{ minor_units: number }>(
    'select minor_units from ledger.currency where code = $1',
    [ccy],
  );
  const m = r.rows[0]?.minor_units;
  if (m === undefined) throw new PostingError(`unknown currency ${ccy}`);
  return m;
}

/** Posts one balanced entry. Same operation key + same request returns the original entry. */
/** Options reserved for ledger-internal callers (reverse, revaluation). */
export interface InternalPostOptions {
  allowReversal?: boolean;
  allowInactiveAccounts?: boolean;
}

export async function post(
  c: PoolClient,
  raw: PostingRequest,
  postedBy: string,
  internal: InternalPostOptions = {},
): Promise<PostedEntry> {
  const req = postingRequest.parse(raw);
  if (req.reversalOfId && !internal.allowReversal) {
    throw new PostingError('use reverse() to post a reversal');
  }
  const requestHash = createHash('sha256').update(canonicalJson(req)).digest('hex');

  // Idempotency: the unique (company, operation_key) index makes a concurrent duplicate wait
  // for the first transaction and then fail; we look up first to return a clean replay.
  // Serialize posts with the same key in this company, so a concurrent duplicate replays cleanly.
  await c.query("select pg_advisory_xact_lock(hashtext($1 || ':' || $2))", [
    req.companyId,
    req.operationKey,
  ]);
  const prior = await c.query<{ id: string; entry_no: string; request_hash: string }>(
    'select id, entry_no, request_hash from ledger.journal_entry where company_id = $1 and operation_key = $2',
    [req.companyId, req.operationKey],
  );
  const hit = prior.rows[0];
  if (hit) {
    if (hit.request_hash !== requestHash)
      throw new PostingError('operation key reused with a different posting');
    return { id: hit.id, entryNo: Number(hit.entry_no), replayed: true };
  }

  const s = await c.query<Settings>(
    'select functional_currency, rounding_account_id from ledger.company_settings where company_id = $1',
    [req.companyId],
  );
  const settings = s.rows[0];
  if (!settings) throw new PostingError('company has no ledger settings');
  const fc = settings.functional_currency;
  const fMinor = await minorUnits(c, fc);

  const period = await c.query<{ id: string; status: string }>(
    'select id, status from ledger.period where company_id = $1 and $2::date between starts_on and ends_on',
    [req.companyId, req.accountingDate],
  );
  const p = period.rows[0];
  if (!p) throw new PostingError(`no period for ${req.accountingDate}`);
  if (p.status === 'closed') throw new PostingError(`period for ${req.accountingDate} is closed`);

  // Accounts must exist in this company, be active, and respect currency restrictions.
  const ids = [...new Set(req.lines.map((l) => l.accountId))];
  const acc = await c.query<{ id: string; currency: string | null; active: boolean }>(
    'select id, currency, active from ledger.account where company_id = $1 and id = any ($2::uuid[])',
    [req.companyId, ids],
  );
  const accounts = new Map(acc.rows.map((a) => [a.id, a]));

  const lines: PreparedLine[] = [];
  for (const [i, l] of req.lines.entries()) {
    const a = accounts.get(l.accountId);
    if (!a) throw new PostingError(`line ${i + 1}: account not found in this company`);
    if (!a.active && !internal.allowInactiveAccounts) {
      throw new PostingError(`line ${i + 1}: account is inactive`);
    }
    if (a.currency && a.currency !== l.currency) {
      throw new PostingError(`line ${i + 1}: account only accepts ${a.currency}`);
    }
    const txnMinor = await minorUnits(c, l.currency);
    const txn = new Decimal(l.amount);
    if (!roundTo(txn, txnMinor).equals(txn)) {
      throw new PostingError(`line ${i + 1}: ${l.currency} has ${txnMinor} decimal places`);
    }
    // Reversals copy stored, already-validated lines (including rounding lines with amount 0).
    if (
      !internal.allowReversal &&
      l.currency === fc &&
      l.functionalAmount &&
      !new Decimal(l.functionalAmount).equals(txn)
    ) {
      throw new PostingError(
        `line ${i + 1}: a ${fc} line's functional amount must equal its amount`,
      );
    }
    let rate = { value: '1', type: 'spot', source: 'identity', date: req.accountingDate };
    if (l.currency !== fc) {
      if (!l.rate)
        throw new PostingError(`line ${i + 1}: an exchange rate is required for ${l.currency}`);
      rate = l.rate;
    }
    const func = l.functionalAmount
      ? new Decimal(l.functionalAmount)
      : roundTo(txn.times(rate.value), fMinor);
    lines.push({ ...l, txn, func, rate });
  }

  // Rounding: a difference of at most one minor unit per foreign line goes to the rounding account.
  const sum = (side: 'debit' | 'credit') =>
    lines.filter((l) => l.side === side).reduce((acc, l) => acc.plus(l.func), new Decimal(0));
  const diff = sum('debit').minus(sum('credit'));
  if (!diff.isZero()) {
    const foreign = lines.filter((l) => l.currency !== fc && !l.functionalAmount).length;
    const tolerance = new Decimal(10).pow(-fMinor).times(foreign);
    if (foreign === 0 || diff.abs().greaterThan(tolerance)) {
      throw new PostingError(`entry does not balance (difference ${diff.toFixed()} ${fc})`);
    }
    if (!settings.rounding_account_id)
      throw new PostingError('rounding difference but no rounding account is set');
    lines.push({
      accountId: settings.rounding_account_id,
      side: diff.isPositive() ? ('credit' as const) : ('debit' as const),
      amount: '0',
      currency: fc,
      txn: new Decimal(0),
      func: diff.abs(),
      rate: { value: '1', type: 'spot', source: 'rounding', date: req.accountingDate },
      memo: 'FX rounding',
    });
  }

  // Gapless number: lock the series row for this company inside the transaction.
  await c.query(
    "insert into ledger.series (company_id, series, next_no) values ($1, 'journal', 1) on conflict do nothing",
    [req.companyId],
  );
  const no = await c.query<{ next_no: string }>(
    "update ledger.series set next_no = next_no + 1 where company_id = $1 and series = 'journal' returning next_no - 1 as next_no",
    [req.companyId],
  );
  const entryNo = Number(no.rows[0]?.next_no);

  const e = await c.query<{ id: string }>(
    `insert into ledger.journal_entry (company_id, entry_no, operation_key, request_hash, accounting_date, period_id,
       functional_currency, source_module, source_doc_type, source_doc_id, source_revision, memo, reversal_of_id, posted_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [
      req.companyId,
      entryNo,
      req.operationKey,
      requestHash,
      req.accountingDate,
      p.id,
      fc,
      req.source.module,
      req.source.docType,
      req.source.docId,
      req.source.revision,
      req.memo ?? null,
      req.reversalOfId ?? null,
      postedBy,
    ],
  );
  const entryId = e.rows[0]?.id as string;
  for (const [i, l] of lines.entries()) {
    const debit = l.side === 'debit';
    await c.query(
      `insert into ledger.journal_line (entry_id, company_id, line_no, account_id, debit_txn, credit_txn, txn_currency,
         rate, rate_type, rate_source, rate_date, debit_func, credit_func, dimensions, partner_type, partner_id, tax_code, memo)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        entryId,
        req.companyId,
        i + 1,
        l.accountId,
        debit ? l.txn.toFixed() : '0',
        debit ? '0' : l.txn.toFixed(),
        l.currency,
        l.rate.value,
        l.rate.type,
        l.rate.source,
        l.rate.date,
        debit ? l.func.toFixed() : '0',
        debit ? '0' : l.func.toFixed(),
        JSON.stringify(l.dimensions ?? {}),
        l.partner?.type ?? null,
        l.partner?.id ?? null,
        l.taxCode ?? null,
        l.memo ?? null,
      ],
    );
  }
  return { id: entryId, entryNo, replayed: false };
}

/** Reverses a posted entry with a linked mirror entry (never edits or deletes the original). */
export async function reverse(
  c: PoolClient,
  entryId: string,
  opts: { operationKey: string; accountingDate: string; memo?: string },
  postedBy: string,
): Promise<PostedEntry> {
  const e = await c.query<{
    company_id: string;
    source_module: string;
    source_doc_type: string;
    source_doc_id: string;
  }>(
    'select company_id, source_module, source_doc_type, source_doc_id from ledger.journal_entry where id = $1',
    [entryId],
  );
  const entry = e.rows[0];
  if (!entry) throw new PostingError('entry not found');
  const ls = await c.query<{
    account_id: string;
    debit_txn: string;
    credit_txn: string;
    txn_currency: string;
    rate: string;
    rate_type: 'spot';
    rate_source: string;
    rate_date: Date;
    debit_func: string;
    credit_func: string;
    dimensions: Record<string, string>;
    partner_type: 'customer' | 'vendor' | 'employee' | null;
    partner_id: string | null;
    tax_code: string | null;
  }>('select * from ledger.journal_line where entry_id = $1 order by line_no', [entryId]);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  return post(
    c,
    {
      companyId: entry.company_id,
      operationKey: opts.operationKey,
      accountingDate: opts.accountingDate,
      source: {
        module: entry.source_module,
        docType: `${entry.source_doc_type}.reversal`,
        docId: entry.source_doc_id,
      },
      memo: opts.memo ?? 'Reversal',
      reversalOfId: entryId,
      lines: ls.rows.map((l) => {
        const wasDebit =
          new Decimal(l.debit_func).greaterThan(0) || new Decimal(l.debit_txn).greaterThan(0);
        return {
          accountId: l.account_id,
          side: wasDebit ? ('credit' as const) : ('debit' as const),
          amount: new Decimal(wasDebit ? l.debit_txn : l.credit_txn).toFixed(),
          currency: l.txn_currency,
          rate: {
            value: new Decimal(l.rate).toFixed(),
            type: 'historical' as const,
            source: l.rate_source,
            date: fmt(l.rate_date),
          },
          functionalAmount: new Decimal(wasDebit ? l.debit_func : l.credit_func).toFixed(),
          dimensions: l.dimensions,
          ...(l.partner_type && l.partner_id
            ? { partner: { type: l.partner_type, id: l.partner_id } }
            : {}),
          ...(l.tax_code ? { taxCode: l.tax_code } : {}),
        };
      }),
    },
    postedBy,
    { allowReversal: true, allowInactiveAccounts: true },
  );
}
