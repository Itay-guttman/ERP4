import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { appendAudit } from '@erp4/kernel';

/**
 * Bank statements and reconciliation (spec 6). Matching never writes the ledger. Every write is
 * audited; statements chain (opening = previous closing) and never overlap.
 */

export class BankError extends Error {}

export interface StatementRow {
  valueDate: string;
  description: string;
  amount: string;
  reference?: string;
}

function validDate(iso: string): boolean {
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/**
 * Parses a simple bank CSV with a header row: date (YYYY-MM-DD or DD/MM/YYYY), description,
 * signed amount with a dot decimal, optional reference. Thousands separators, "(5)" negatives and
 * separate debit/credit columns are refused with a clear message; bank-specific formats
 * (Israeli banks, CAMT.053, OFX) are adapters on top [VERIFY specs].
 */
export function parseStatementCsv(csv: string): StatementRow[] {
  const rows: string[][] = [];
  for (const raw of csv.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '"') {
        if (quoted && raw[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = !quoted;
      } else if (ch === ',' && !quoted) {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    rows.push(cells.map((c) => c.trim()));
  }
  const [header, ...body] = rows;
  if (!header || !/date/i.test(header[0] ?? '')) {
    throw new BankError('the first row must be a header starting with "date"');
  }
  return body.map((r, i) => {
    const [date = '', description = '', amount = '', reference] = r;
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date
      : /^(\d{2})\/(\d{2})\/(\d{4})$/.test(date)
        ? `${date.slice(6, 10)}-${date.slice(3, 5)}-${date.slice(0, 2)}`
        : null;
    if (!iso || !validDate(iso)) throw new BankError(`row ${i + 2}: unreadable date "${date}"`);
    if (!/^-?\d{1,14}(\.\d{1,6})?$/.test(amount) || new Decimal(amount).isZero()) {
      throw new BankError(
        `row ${i + 2}: amount "${amount}" must be a signed number like -1234.50 (no thousands separators)`,
      );
    }
    return {
      valueDate: iso,
      description,
      amount: new Decimal(amount).toFixed(),
      ...(reference ? { reference } : {}),
    };
  });
}

/** Hash of the normalized lines, so the same statement re-saved differently is still a duplicate. */
export function statementHash(lines: StatementRow[]): string {
  const canon = lines
    .map((l) =>
      [l.valueDate, l.amount, l.description.replace(/\s+/g, ' '), l.reference ?? ''].join('|'),
    )
    .join('\n');
  return createHash('sha256').update(canon).digest('hex');
}

async function bankAccount(c: PoolClient, accountId: string): Promise<{ currency: string }> {
  const r = await c.query<{ type: string; currency: string | null; is_control: boolean }>(
    'select type, currency, is_control from ledger.account where id = $1',
    [accountId],
  );
  const a = r.rows[0];
  if (!a || a.type !== 'asset' || a.is_control || !a.currency) {
    throw new BankError(
      'not a bank account: it must be a non-control asset account with a fixed currency',
    );
  }
  return { currency: a.currency };
}

export const importInput = z.object({
  companyId: z.uuid(),
  bankAccountId: z.uuid(),
  statementDate: z.iso.date(),
  openingBalance: z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/),
  closingBalance: z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/),
  /** The first statement for an account sets the reconciliation starting point. */
  isFirst: z.boolean().default(false),
  /** First day the statement covers; required for the first statement, else the day after the previous one. */
  periodStart: z.iso.date().optional(),
  csv: z.string().min(1).max(5_000_000),
});

/** Imports a statement once; it must add up, chain to the previous one, and not overlap it. */
export async function importStatement(
  c: PoolClient,
  raw: z.input<typeof importInput>,
  by: string,
): Promise<{ id: string; lines: number }> {
  const x = importInput.parse(raw);
  const { currency } = await bankAccount(c, x.bankAccountId);
  await c.query("select pg_advisory_xact_lock(hashtext('bank.account:' || $1))", [x.bankAccountId]);
  const lines = parseStatementCsv(x.csv);
  if (!lines.length) throw new BankError('the statement has no lines');
  if (lines.some((l) => l.valueDate > x.statementDate)) {
    throw new BankError('a line is dated after the statement date');
  }
  const sum = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));
  if (!new Decimal(x.openingBalance).plus(sum).equals(x.closingBalance)) {
    throw new BankError(
      `statement does not add up: opening ${x.openingBalance} + lines ${sum.toFixed()} ≠ closing ${x.closingBalance}`,
    );
  }
  if (x.isFirst && !x.periodStart) throw new BankError('the first statement needs its periodStart');
  const prev = await c.query<{ statement_date: string; closing_balance: string }>(
    "select to_char(statement_date, 'YYYY-MM-DD') as statement_date, closing_balance from bank.statement where bank_account_id = $1 order by statement_date desc limit 1",
    [x.bankAccountId],
  );
  const last = prev.rows[0];
  if (last && x.isFirst) throw new BankError('this account already has statements');
  if (!last && !x.isFirst)
    throw new BankError('the first statement for an account must be marked isFirst');
  const hash = statementHash(lines);
  const dup = await c.query(
    'select 1 from bank.statement where company_id = $1 and bank_account_id = $2 and source_hash = $3',
    [x.companyId, x.bankAccountId, hash],
  );
  if (dup.rowCount) throw new BankError('this statement was already imported');
  let periodStart = x.periodStart as string;
  if (last) {
    const next = new Date(`${last.statement_date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const expected = next.toISOString().slice(0, 10);
    if (x.periodStart && x.periodStart !== expected) {
      throw new BankError(
        `the statement must start on ${expected}, the day after the previous one`,
      );
    }
    periodStart = expected;
    if (!new Decimal(last.closing_balance).equals(x.openingBalance)) {
      throw new BankError(
        `opening ${x.openingBalance} does not continue the previous closing ${new Decimal(last.closing_balance).toFixed()}`,
      );
    }
  }
  if (periodStart > x.statementDate) throw new BankError('periodStart is after the statement date');
  if (lines.some((l) => l.valueDate < periodStart))
    throw new BankError('a line is dated before the statement period');
  const s = await c.query<{ id: string }>(
    `insert into bank.statement (company_id, bank_account_id, currency, period_start, statement_date, is_first,
       opening_balance, closing_balance, source_hash, imported_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      x.companyId,
      x.bankAccountId,
      currency,
      periodStart,
      x.statementDate,
      x.isFirst,
      x.openingBalance,
      x.closingBalance,
      hash,
      by,
    ],
  );
  const id = s.rows[0]?.id as string;
  for (const [i, l] of lines.entries()) {
    await c.query(
      'insert into bank.statement_line (statement_id, company_id, line_no, value_date, amount, description, reference) values ($1,$2,$3,$4,$5,$6,$7)',
      [id, x.companyId, i + 1, l.valueDate, l.amount, l.description, l.reference ?? null],
    );
  }
  await appendAudit(c, {
    principalType: 'user',
    principalId: by,
    companyId: x.companyId,
    command: 'bank.importStatement',
    entity: 'bank.statement',
    recordId: id,
    payloadHash: hash,
    after: { lines: lines.length, statementDate: x.statementDate, closing: x.closingBalance },
  });
  return { id, lines: lines.length };
}

/**
 * Auto-matches unmatched statement lines to unmatched ledger lines on the same bank account in the
 * statement currency, same signed amount, within ±3 days. Only pairs unique on both sides match.
 */
export async function autoMatch(
  c: PoolClient,
  companyId: string,
  statementId: string,
  by: string,
): Promise<number> {
  const st = await c.query<{ bank_account_id: string; currency: string }>(
    'select bank_account_id, currency from bank.statement where id = $1',
    [statementId],
  );
  const s = st.rows[0];
  if (!s) throw new BankError('statement not found');
  await c.query("select pg_advisory_xact_lock(hashtext('bank.account:' || $1))", [
    s.bank_account_id,
  ]);
  const pairs = await c.query<{ sl: string; jl: string }>(
    `with candidates as (
       select sl.id as sl, jl.id as jl
         from bank.statement_line sl
         join ledger.journal_line jl on jl.account_id = $2 and jl.company_id = $1 and jl.txn_currency = $4
         join ledger.journal_entry je on je.id = jl.entry_id
        where sl.statement_id = $3
          and not exists (select 1 from bank.match m where m.statement_line_id = sl.id)
          and not exists (select 1 from bank.match m where m.journal_line_id = jl.id)
          and (jl.debit_txn - jl.credit_txn) = sl.amount
          and je.accounting_date between sl.value_date - 3 and sl.value_date + 3
          and je.accounting_date >= (select period_start from bank.statement f where f.bank_account_id = $2 and f.is_first)
     )
     select sl, jl from candidates c1
      where (select count(*) from candidates c2 where c2.sl = c1.sl) = 1
        and (select count(*) from candidates c3 where c3.jl = c1.jl) = 1`,
    [companyId, s.bank_account_id, statementId, s.currency],
  );
  for (const p of pairs.rows) {
    await c.query(
      "insert into bank.match (statement_line_id, company_id, journal_line_id, method, matched_by) values ($1,$2,$3,'auto',$4)",
      [p.sl, companyId, p.jl, by],
    );
  }
  await appendAudit(c, {
    principalType: 'user',
    principalId: by,
    companyId,
    command: 'bank.autoMatch',
    entity: 'bank.statement',
    recordId: statementId,
    payloadHash: statementId,
    after: { matched: pairs.rows.length },
  });
  return pairs.rows.length;
}

/** Manual match: same bank account, statement currency and amount. */
export async function matchManually(
  c: PoolClient,
  companyId: string,
  statementLineId: string,
  journalLineId: string,
  by: string,
): Promise<void> {
  const r = await c.query<{ ok: boolean; account: string }>(
    `select (jl.account_id = s.bank_account_id and jl.txn_currency = s.currency and (jl.debit_txn - jl.credit_txn) = sl.amount
             and (select accounting_date from ledger.journal_entry where id = jl.entry_id)
                 >= (select period_start from bank.statement f where f.bank_account_id = s.bank_account_id and f.is_first)) as ok,
            s.bank_account_id as account
       from bank.statement_line sl join bank.statement s on s.id = sl.statement_id, ledger.journal_line jl
      where sl.id = $1 and jl.id = $2`,
    [statementLineId, journalLineId],
  );
  const row = r.rows[0];
  if (!row?.ok) {
    throw new BankError(
      'the ledger line is on another account, in another currency or has a different amount',
    );
  }
  await c.query("select pg_advisory_xact_lock(hashtext('bank.account:' || $1))", [row.account]);
  const taken = await c.query(
    'select 1 from bank.match where statement_line_id = $1 or journal_line_id = $2',
    [statementLineId, journalLineId],
  );
  if (taken.rowCount) throw new BankError('one of these lines is already matched');
  await c.query(
    "insert into bank.match (statement_line_id, company_id, journal_line_id, method, matched_by) values ($1,$2,$3,'manual',$4)",
    [statementLineId, companyId, journalLineId, by],
  );
  await appendAudit(c, {
    principalType: 'user',
    principalId: by,
    companyId,
    command: 'bank.match',
    entity: 'bank.match',
    recordId: statementLineId,
    payloadHash: journalLineId,
    after: { journalLineId },
  });
}

/** Undoes a match (refused by the database when the ledger line's period is closed). */
export async function unmatch(
  c: PoolClient,
  companyId: string,
  statementLineId: string,
  by: string,
): Promise<void> {
  const m = await c.query<{ journal_line_id: string }>(
    'delete from bank.match where statement_line_id = $1 returning journal_line_id',
    [statementLineId],
  );
  const gone = m.rows[0];
  if (!gone) throw new BankError('the line is not matched');
  await appendAudit(c, {
    principalType: 'user',
    principalId: by,
    companyId,
    command: 'bank.unmatch',
    entity: 'bank.match',
    recordId: statementLineId,
    payloadHash: gone.journal_line_id,
    before: { journalLineId: gone.journal_line_id },
  });
}

/**
 * Reconciliation as of a statement's date, across all statements of the account since the
 * starting statement: closing = opening(first) + books since start + bank-only items - books-only
 * items. An item counts as reconciled only when its match partner is dated on or before as-of.
 */
export async function reconciliation(c: PoolClient, companyId: string, statementId: string) {
  const st = await c.query<{
    bank_account_id: string;
    currency: string;
    statement_date: string;
    closing_balance: string;
  }>(
    "select bank_account_id, currency, to_char(statement_date, 'YYYY-MM-DD') as statement_date, closing_balance from bank.statement where id = $1",
    [statementId],
  );
  const s = st.rows[0];
  if (!s) throw new BankError('statement not found');
  const first = await c.query<{ period_start: string; opening_balance: string }>(
    "select to_char(period_start, 'YYYY-MM-DD') as period_start, opening_balance from bank.statement where bank_account_id = $1 and is_first",
    [s.bank_account_id],
  );
  const start = first.rows[0];
  if (!start) throw new BankError('no starting statement for this account');
  const params = [companyId, s.bank_account_id, s.currency, start.period_start, s.statement_date];
  const books = await c.query<{ b: string | null }>(
    `select sum(jl.debit_txn - jl.credit_txn) as b from ledger.journal_line jl join ledger.journal_entry je on je.id = jl.entry_id
      where jl.company_id = $1 and jl.account_id = $2 and jl.txn_currency = $3 and je.accounting_date between $4::date and $5::date`,
    params,
  );
  const bankOnly = await c.query<{
    id: string;
    value_date: string;
    amount: string;
    description: string;
  }>(
    `select sl.id, to_char(sl.value_date, 'YYYY-MM-DD') as value_date, sl.amount, sl.description
       from bank.statement_line sl join bank.statement st on st.id = sl.statement_id
      where st.bank_account_id = $2 and st.company_id = $1 and st.currency = $3 and sl.value_date between $4::date and $5::date
        and not exists (
          select 1 from bank.match m join ledger.journal_line jl on jl.id = m.journal_line_id
            join ledger.journal_entry je on je.id = jl.entry_id
           where m.statement_line_id = sl.id and je.accounting_date between $4::date and $5::date)
      order by sl.value_date`,
    params,
  );
  const booksOnly = await c.query<{
    id: string;
    accounting_date: string;
    amount: string;
    memo: string | null;
  }>(
    `select jl.id, to_char(je.accounting_date, 'YYYY-MM-DD') as accounting_date, (jl.debit_txn - jl.credit_txn) as amount, je.memo
       from ledger.journal_line jl join ledger.journal_entry je on je.id = jl.entry_id
      where jl.company_id = $1 and jl.account_id = $2 and jl.txn_currency = $3 and je.accounting_date between $4::date and $5::date
        and not exists (
          select 1 from bank.match m join bank.statement_line sl on sl.id = m.statement_line_id
           where m.journal_line_id = jl.id and sl.value_date <= $5::date)
      order by je.accounting_date`,
    params,
  );
  const sum = (rows: { amount: string }[]) =>
    rows.reduce((t, r) => t.plus(r.amount), new Decimal(0));
  const booksSince = new Decimal(books.rows[0]?.b ?? 0);
  const explained = new Decimal(start.opening_balance)
    .plus(booksSince)
    .plus(sum(bankOnly.rows))
    .minus(sum(booksOnly.rows));
  return {
    statementClosing: new Decimal(s.closing_balance).toFixed(2),
    booksSinceStart: booksSince.toFixed(2),
    unmatchedOnStatement: bankOnly.rows,
    unmatchedInBooks: booksOnly.rows,
    difference: new Decimal(s.closing_balance).minus(explained).toFixed(2),
  };
}
