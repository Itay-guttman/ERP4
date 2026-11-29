import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { post, PostingError, reverse } from './post.ts';

/**
 * Opening balances for a migration (T40). Everything opens against one clearing account, kept in
 * ledger.company_settings. Control accounts (AR, AP, stock, and any account marked control) are
 * never opened from a trial balance: they come from opening documents and opening stock, so
 * subledgers and GL agree. When the source trial balance balances, the clearing account ends at
 * exactly zero. A company has one opening entry; a corrected trial balance replaces it only
 * after the previous one is reversed.
 */

const NORMAL: Record<string, 'debit' | 'credit'> = {
  asset: 'debit',
  expense: 'debit',
  liability: 'credit',
  equity: 'credit',
  income: 'credit',
};

/** The opening clearing account (default code 3990), created and recorded on first use. */
export async function openingAccount(c: PoolClient, companyId: string): Promise<string> {
  const set = await c.query<{ opening_clearing_account_id: string | null }>(
    'select opening_clearing_account_id from ledger.company_settings where company_id = $1 for update',
    [companyId],
  );
  if (!set.rows[0]) throw new PostingError('company has no ledger settings');
  if (set.rows[0].opening_clearing_account_id) return set.rows[0].opening_clearing_account_id;
  const existing = await c.query<{
    id: string;
    type: string;
    is_control: boolean;
    currency: string | null;
    active: boolean;
  }>(
    "select id, type, is_control, currency, active from ledger.account where company_id = $1 and code = '3990'",
    [companyId],
  );
  let id = existing.rows[0]?.id;
  const e = existing.rows[0];
  if (e && (e.type !== 'equity' || e.is_control || e.currency || !e.active))
    throw new PostingError(
      'account 3990 exists and cannot serve as opening clearing (it must be an active equity account without a currency)',
    );
  if (!id) {
    const r = await c.query<{ id: string }>(
      `insert into ledger.account (company_id, code, name_he, name_en, type, normal_balance)
       values ($1, '3990', 'יתרות פתיחה - חשבון מעבר', 'Opening balance clearing', 'equity', 'credit') returning id`,
      [companyId],
    );
    id = r.rows[0]?.id as string;
  }
  await c.query(
    'update ledger.company_settings set opening_clearing_account_id = $2 where company_id = $1',
    [companyId, id],
  );
  return id;
}

export const accountInput = z.object({
  companyId: z.uuid(),
  code: z.string().regex(/^[A-Za-z0-9._-]{1,30}$/),
  nameHe: z.string().min(1).max(200),
  nameEn: z.string().min(1).max(200),
  type: z.enum(['asset', 'liability', 'equity', 'income', 'expense']),
  /**
   * A subledger account from the old system (e.g. Priority's account per customer or supplier,
   * or stock): kept for history and excluded from the opening trial balance.
   */
  isControl: z.boolean().default(false),
});

/** Adds a GL account (migration of a chart of accounts, or by hand). */
export async function createAccount(
  c: PoolClient,
  raw: z.input<typeof accountInput>,
): Promise<{ id: string }> {
  const x = accountInput.parse(raw);
  const r = await c.query<{ id: string }>(
    `insert into ledger.account (company_id, code, name_he, name_en, type, normal_balance, is_control, control_module)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [
      x.companyId,
      x.code,
      x.nameHe,
      x.nameEn,
      x.type,
      NORMAL[x.type],
      x.isControl,
      x.isControl ? 'external' : null,
    ],
  );
  return { id: r.rows[0]?.id as string };
}

const amount = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
export const openingBalancesInput = z.object({
  companyId: z.uuid(),
  date: z.iso.date(),
  operationKey: z.string().min(1).max(100),
  lines: z
    .array(
      z.object({
        accountCode: z.string().min(1).max(30),
        debit: amount.optional(),
        credit: amount.optional(),
        /** For a foreign-currency account (e.g. a USD bank): its currency and balance in that currency. */
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        foreignAmount: amount.optional(),
      }),
    )
    .min(1)
    .max(5000),
});

interface PlannedLine {
  accountId: string;
  side: 'debit' | 'credit';
  amount: string;
  currency: string;
  rate?: { value: string; type: 'spot'; source: string; date: string };
}

/** Validates a trial balance and computes the entry without posting it (for a dry run). */
export async function planOpeningBalances(
  c: PoolClient,
  raw: z.input<typeof openingBalancesInput>,
): Promise<{
  lines: PlannedLine[];
  toClearing: string;
  errors: string[];
  clearing: string;
  fc: string;
}> {
  const x = openingBalancesInput.parse(raw);
  const s = await c.query<{ code: string; minor: number }>(
    `select cs.functional_currency as code, cu.minor_units as minor from ledger.company_settings cs
       join ledger.currency cu on cu.code = cs.functional_currency where cs.company_id = $1`,
    [x.companyId],
  );
  const fc = s.rows[0];
  if (!fc) throw new PostingError('company has no ledger settings');
  const clearing = await openingAccount(c, x.companyId);
  const accts = await c.query<{
    id: string;
    code: string;
    is_control: boolean;
    currency: string | null;
    active: boolean;
  }>(
    'select id, code, is_control, currency, active from ledger.account where company_id = $1 and code = any ($2::text[])',
    [x.companyId, x.lines.map((l) => l.accountCode)],
  );
  const partners = await c.query<{ code: string }>(
    'select code from ar.customer where company_id = $1 union select code from ap.vendor where company_id = $1',
    [x.companyId],
  );
  const partnerCodes = new Set(partners.rows.map((p) => p.code));
  const byCode = new Map(accts.rows.map((a) => [a.code, a]));
  const lines: PlannedLine[] = [];
  const errors: string[] = [];
  let net = new Decimal(0);
  for (const [i, l] of x.lines.entries()) {
    const row = `row ${i + 1} (${l.accountCode})`;
    const a = byCode.get(l.accountCode);
    if (!a) {
      errors.push(`${row}: account does not exist; import the chart of accounts first`);
      continue;
    }
    if (a.id === clearing) {
      errors.push(`${row}: this is the opening clearing account`);
      continue;
    }
    if (!a.active) {
      errors.push(`${row}: account is inactive`);
      continue;
    }
    if (a.is_control || partnerCodes.has(l.accountCode)) {
      errors.push(
        `${row}: a control or customer/vendor account; open it with open documents or opening stock`,
      );
      continue;
    }
    const d = new Decimal(l.debit ?? 0)
      .minus(l.credit ?? 0)
      .toDecimalPlaces(fc.minor, Decimal.ROUND_HALF_UP);
    if (d.isZero()) continue;
    const ccy = l.currency ?? a.currency ?? fc.code;
    if (a.currency && a.currency !== ccy) {
      errors.push(`${row}: the account is in ${a.currency}, the line in ${ccy}`);
      continue;
    }
    if (ccy !== fc.code) {
      // Foreign balance: transaction amount in its currency, functional value from the trial balance.
      if (!l.foreignAmount || new Decimal(l.foreignAmount).isZero()) {
        errors.push(`${row}: give the balance in ${ccy} (foreignAmount)`);
        continue;
      }
      const rate = d.abs().dividedBy(l.foreignAmount).toDecimalPlaces(10, Decimal.ROUND_HALF_UP);
      lines.push({
        accountId: a.id,
        side: d.gt(0) ? 'debit' : 'credit',
        amount: new Decimal(l.foreignAmount).toFixed(),
        currency: ccy,
        rate: { value: rate.toFixed(), type: 'spot', source: 'opening', date: x.date },
      });
    } else
      lines.push({
        accountId: a.id,
        side: d.gt(0) ? 'debit' : 'credit',
        amount: d.abs().toFixed(),
        currency: fc.code,
      });
    net = net.plus(d);
  }
  if (!net.isZero())
    lines.push({
      accountId: clearing,
      side: net.gt(0) ? 'credit' : 'debit',
      amount: net.abs().toFixed(),
      currency: fc.code,
    });
  return { lines, toClearing: net.neg().toFixed(), errors, clearing, fc: fc.code };
}

/** One opening entry from a trial balance; the difference goes to the clearing account. */
export async function postOpeningBalances(
  c: PoolClient,
  raw: z.input<typeof openingBalancesInput>,
  by: string,
): Promise<{ entryId: string; lines: number; toClearing: string; replayed: boolean }> {
  const x = openingBalancesInput.parse(raw);
  await c.query("select pg_advisory_xact_lock(hashtext('ledger.opening:' || $1))", [x.companyId]);
  const existing = await c.query<{ id: string; entry_no: string; operation_key: string }>(
    `select e.id, e.entry_no::text, e.operation_key from ledger.journal_entry e
      where e.company_id = $1 and e.source_module = 'ledger' and e.source_doc_type = 'opening' and e.reversal_of_id is null
        and not exists (select 1 from ledger.journal_entry r where r.reversal_of_id = e.id)`,
    [x.companyId],
  );
  const prior = existing.rows[0];
  if (prior && prior.operation_key !== `opening:${x.operationKey}`)
    throw new PostingError(
      `an opening entry already exists (entry ${prior.entry_no}); reverse it first to post a corrected trial balance`,
    );
  const plan = await planOpeningBalances(c, x);
  if (plan.errors.length) throw new PostingError(plan.errors.slice(0, 10).join('; '));
  if (!plan.lines.length) throw new PostingError('the trial balance has no amounts');
  const e = await post(
    c,
    {
      companyId: x.companyId,
      operationKey: `opening:${x.operationKey}`,
      accountingDate: x.date,
      source: { module: 'ledger', docType: 'opening', docId: x.operationKey },
      memo: 'Opening balances',
      lines: plan.lines,
    },
    by,
  );
  return {
    entryId: e.id,
    lines: plan.lines.length,
    toClearing: plan.toClearing,
    replayed: e.replayed,
  };
}

export const reverseOpeningInput = z.object({
  companyId: z.uuid(),
  date: z.iso.date(),
  operationKey: z.string().min(1).max(100),
});

/** Reverses the company's opening entry, so a corrected trial balance can be posted. */
export async function reverseOpeningBalances(
  c: PoolClient,
  raw: z.input<typeof reverseOpeningInput>,
  by: string,
): Promise<{ reversedEntryId: string; entryId: string }> {
  const x = reverseOpeningInput.parse(raw);
  await c.query("select pg_advisory_xact_lock(hashtext('ledger.opening:' || $1))", [x.companyId]);
  const r = await c.query<{ id: string }>(
    `select e.id from ledger.journal_entry e
      where e.company_id = $1 and e.source_module = 'ledger' and e.source_doc_type = 'opening' and e.reversal_of_id is null
        and not exists (select 1 from ledger.journal_entry r where r.reversal_of_id = e.id)`,
    [x.companyId],
  );
  const id = r.rows[0]?.id;
  if (!id) throw new PostingError('there is no opening entry to reverse');
  const e = await reverse(
    c,
    id,
    {
      operationKey: `opening-reversal:${x.operationKey}`,
      accountingDate: x.date,
      memo: 'Reverse opening balances',
    },
    by,
  );
  return { reversedEntryId: id, entryId: e.id };
}
