import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';

/** Reports read the ledger only (spec 4.5). Amounts are functional-currency decimal strings. */

export interface TbRow {
  accountId: string;
  code: string;
  name_he: string;
  name_en: string;
  type: string;
  debit: string;
  credit: string;
  balance: string;
}

export async function trialBalance(
  c: PoolClient,
  companyId: string,
  asOf: string,
): Promise<{ rows: TbRow[]; totalDebit: string; totalCredit: string }> {
  const r = await c.query<{
    id: string;
    code: string;
    name_he: string;
    name_en: string;
    type: string;
    debit: string;
    credit: string;
  }>(
    `select a.id, a.code, a.name_he, a.name_en, a.type,
            coalesce(sum(l.debit_func), 0) as debit, coalesce(sum(l.credit_func), 0) as credit
       from ledger.account a
       left join ledger.journal_line l on l.account_id = a.id
       left join ledger.journal_entry e on e.id = l.entry_id
      where a.company_id = $1 and (e.id is null or e.accounting_date <= $2::date)
      group by a.id order by a.code`,
    [companyId, asOf],
  );
  let td = new Decimal(0);
  let tc = new Decimal(0);
  const rows = r.rows
    .map((x) => {
      const d = new Decimal(x.debit);
      const cr = new Decimal(x.credit);
      td = td.plus(d);
      tc = tc.plus(cr);
      return {
        accountId: x.id,
        code: x.code,
        name_he: x.name_he,
        name_en: x.name_en,
        type: x.type,
        debit: d.toFixed(2),
        credit: cr.toFixed(2),
        balance: d.minus(cr).toFixed(2),
      };
    })
    .filter((x) => x.debit !== '0.00' || x.credit !== '0.00');
  return { rows, totalDebit: td.toFixed(2), totalCredit: tc.toFixed(2) };
}

export async function glDetail(
  c: PoolClient,
  companyId: string,
  accountId: string,
  from: string,
  to: string,
) {
  const r = await c.query(
    `select e.entry_no, e.accounting_date, e.source_module, e.source_doc_type, e.source_doc_id, e.memo,
            l.line_no, l.debit_txn, l.credit_txn, l.txn_currency, l.rate, l.debit_func, l.credit_func
       from ledger.journal_line l join ledger.journal_entry e on e.id = l.entry_id
      where l.company_id = $1 and l.account_id = $2 and e.accounting_date between $3::date and $4::date
      order by e.accounting_date, e.entry_no, l.line_no`,
    [companyId, accountId, from, to],
  );
  return r.rows;
}

/** Income minus expenses between two dates (positive = profit). */
export async function profitAndLoss(c: PoolClient, companyId: string, from: string, to: string) {
  const r = await c.query<{
    type: string;
    code: string;
    name_en: string;
    name_he: string;
    net: string;
  }>(
    `select a.type, a.code, a.name_en, a.name_he, sum(l.credit_func - l.debit_func) as net
       from ledger.journal_line l join ledger.journal_entry e on e.id = l.entry_id
       join ledger.account a on a.id = l.account_id
      where l.company_id = $1 and a.type in ('income', 'expense') and e.accounting_date between $2::date and $3::date
      group by a.id order by a.code`,
    [companyId, from, to],
  );
  const income = r.rows
    .filter((x) => x.type === 'income')
    .reduce((s, x) => s.plus(x.net), new Decimal(0));
  const expense = r.rows
    .filter((x) => x.type === 'expense')
    .reduce((s, x) => s.plus(x.net).neg().neg(), new Decimal(0));
  const net = r.rows.reduce((s, x) => s.plus(x.net), new Decimal(0));
  return {
    lines: r.rows.map((x) => ({ ...x, net: new Decimal(x.net).toFixed(2) })),
    income: income.toFixed(2),
    expenses: expense.neg().toFixed(2),
    profit: net.toFixed(2),
  };
}

/** Assets = liabilities + equity + profit to date (current earnings shown separately). */
export async function balanceSheet(c: PoolClient, companyId: string, asOf: string) {
  const r = await c.query<{ type: string; total: string }>(
    `select a.type, sum(l.debit_func - l.credit_func) as total
       from ledger.journal_line l join ledger.journal_entry e on e.id = l.entry_id
       join ledger.account a on a.id = l.account_id
      where l.company_id = $1 and e.accounting_date <= $2::date
      group by a.type`,
    [companyId, asOf],
  );
  const t = (k: string) => new Decimal(r.rows.find((x) => x.type === k)?.total ?? 0);
  const assets = t('asset');
  const liabilities = t('liability').neg();
  const equity = t('equity').neg();
  const earnings = t('income').plus(t('expense')).neg();
  return {
    assets: assets.toFixed(2),
    liabilities: liabilities.toFixed(2),
    equity: equity.toFixed(2),
    currentEarnings: earnings.toFixed(2),
    balanced: assets.equals(liabilities.plus(equity).plus(earnings)),
  };
}
