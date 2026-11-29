import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { ModuleDef } from '@erp4/entities';
import { post, roundTo } from '@erp4/ledger';
import { L, date, money, num, ref, status, text } from './defs.ts';

export class AssetsError extends Error {}

export const assets: ModuleDef = {
  key: 'fa',
  label: L('רכוש קבוע', 'Fixed assets'),
  summary: L(
    'נכסים, קטגוריות ופחת חודשי לספרים',
    'Assets, categories and monthly depreciation to the ledger',
  ),
  entities: [
    {
      name: 'fa.asset',
      module: 'fa',
      label: L('נכס', 'Asset'),
      plural: L('נכסים', 'Assets'),
      display: 'name',
      fields: [
        text('name', 'שם', 'Name', { required: true }),
        text('tag', 'מספר נכס', 'Asset tag'),
        ref('category_id', 'קטגוריה', 'Category', 'fa.category', { required: true }),
        date('acquired_on', 'תאריך רכישה', 'Acquired on', { required: true }),
        money('cost', 'עלות', 'Cost', { required: true }),
        money('salvage', 'ערך גרט', 'Salvage value'),
        status('status', 'סטטוס', 'Status', [
          ['active', 'פעיל', 'Active'],
          ['disposed', 'נגרע', 'Disposed'],
        ]),
      ],
    },
    {
      name: 'fa.category',
      module: 'fa',
      label: L('קטגוריה', 'Category'),
      plural: L('קטגוריות', 'Categories'),
      display: 'name',
      fields: [
        text('name', 'שם', 'Name', { required: true }),
        num('useful_life_months', 'אורך חיים (חודשים)', 'Useful life (months)', { required: true }),
        ref('asset_account_id', 'חשבון נכס', 'Asset account', 'ledger.account', { required: true }),
        ref(
          'accumulated_account_id',
          'חשבון פחת נצבר',
          'Accumulated depreciation',
          'ledger.account',
          { required: true },
        ),
        ref('expense_account_id', 'חשבון הוצאות פחת', 'Depreciation expense', 'ledger.account', {
          required: true,
        }),
      ],
    },
  ],
  actions: [
    {
      command: 'fa.runDepreciation',
      label: L('הרץ פחת לחודש', 'Run depreciation for a month'),
      fields: [text('period', 'חודש (YYYY-MM)', 'Month (YYYY-MM)', { required: true })],
    },
  ],
};

export const depreciationInput = z.object({
  companyId: z.uuid(),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'a month as YYYY-MM'),
  operationKey: z.string().min(1).max(100),
});

const nextMonth = (p: string) => {
  const [y, m] = p.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};
const lastDay = (p: string) => {
  const [y, m] = p.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * Straight-line depreciation for one month (policy: from the month after acquisition; the last
 * month takes the remainder so the total equals cost minus salvage). Months run in order per
 * asset; a skipped month is refused. One journal entry per category: Dr expense / Cr accumulated.
 * Israeli tax depreciation rates (תקנות מס הכנסה (פחת)) are set per category by the user [VERIFY].
 */
export async function runDepreciation(
  c: PoolClient,
  raw: z.input<typeof depreciationInput>,
  by: string,
): Promise<{
  period: string;
  assets: number;
  total: string;
  replayed: boolean;
  behind: { assetId: string; runFirst: string }[];
}> {
  const x = depreciationInput.parse(raw);
  // One run per company and month at a time.
  await c.query("select pg_advisory_xact_lock(hashtext('fa.dep:' || $1 || ':' || $2))", [
    x.companyId,
    x.period,
  ]);
  const done = await c.query<{ n: string; total: string | null }>(
    'select count(*) as n, sum(amount) as total from fa.depreciation where company_id = $1 and period = $2',
    [x.companyId, x.period],
  );
  const fc = await c.query<{ code: string; minor: number }>(
    `select s.functional_currency as code, cu.minor_units as minor from ledger.company_settings s
       join ledger.currency cu on cu.code = s.functional_currency where s.company_id = $1`,
    [x.companyId],
  );
  const cur = fc.rows[0];
  if (!cur) throw new AssetsError('company has no ledger settings');
  const rows = await c.query<{
    id: string;
    category_id: string;
    acquired: string;
    cost: string;
    salvage: string | null;
    life: string;
    expense: string;
    accumulated: string;
    last_period: string | null;
    depreciated: string;
    months: string;
  }>(
    `select a.id, a.category_id, to_char(a.acquired_on, 'YYYY-MM') as acquired, a.cost, a.salvage,
            k.useful_life_months as life, k.expense_account_id as expense, k.accumulated_account_id as accumulated,
            (select max(period) from fa.depreciation d where d.asset_id = a.id) as last_period,
            coalesce((select sum(amount) from fa.depreciation d where d.asset_id = a.id), 0) as depreciated,
            (select count(*) from fa.depreciation d where d.asset_id = a.id) as months
       from fa.asset a join fa.category k on k.id = a.category_id
      where a.company_id = $1 and a.status = 'active'
      order by a.id
      for update of a`,
    [x.companyId],
  );
  const perCategory = new Map<string, { expense: string; accumulated: string; total: Decimal }>();
  const lines: { assetId: string; categoryId: string; amount: Decimal }[] = [];
  const behind: { assetId: string; runFirst: string }[] = [];
  for (const a of rows.rows) {
    const first = nextMonth(a.acquired);
    const due = a.last_period ? nextMonth(a.last_period) : first;
    const base = new Decimal(a.cost).minus(a.salvage ?? 0);
    const left = base.minus(a.depreciated);
    if (left.lte(0) || x.period < due) continue; // fully depreciated, not started, or already done
    // An asset entered late is reported, not a block for everyone: run its earlier months first.
    if (x.period > due) {
      behind.push({ assetId: a.id, runFirst: due });
      continue;
    }
    const monthly = roundTo(base.dividedBy(a.life), cur.minor);
    // The last month of the useful life (or a monthly amount that rounds to zero) takes the rest.
    const last = Number(a.months) + 1 >= Number(a.life) || monthly.isZero();
    const amount = last ? left : Decimal.min(monthly, left);
    lines.push({ assetId: a.id, categoryId: a.category_id, amount });
    const k = perCategory.get(a.category_id) ?? {
      expense: a.expense,
      accumulated: a.accumulated,
      total: new Decimal(0),
    };
    k.total = k.total.plus(amount);
    perCategory.set(a.category_id, k);
  }
  if (!lines.length && Number(done.rows[0]?.n) > 0)
    return {
      period: x.period,
      assets: Number(done.rows[0]?.n),
      total: new Decimal(done.rows[0]?.total ?? 0).toFixed(),
      replayed: true,
      behind,
    };
  const entryOf = new Map<string, string>();
  for (const [categoryId, k] of [...perCategory.entries()].sort()) {
    if (k.total.isZero()) continue;
    const e = await post(
      c,
      {
        companyId: x.companyId,
        // Unique per set of assets, so a month can be completed later for assets entered late.
        operationKey: `fa.dep:${x.period}:${categoryId}:${createHash('sha256')
          .update(
            lines
              .filter((l) => l.categoryId === categoryId)
              .map((l) => l.assetId)
              .sort()
              .join(','),
          )
          .digest('hex')
          .slice(0, 16)}`,
        accountingDate: lastDay(x.period),
        source: { module: 'fa', docType: 'depreciation', docId: `${x.period}:${categoryId}` },
        memo: `Depreciation ${x.period}`,
        lines: [
          { accountId: k.expense, side: 'debit', amount: k.total.toFixed(), currency: cur.code },
          {
            accountId: k.accumulated,
            side: 'credit',
            amount: k.total.toFixed(),
            currency: cur.code,
          },
        ],
      },
      by,
    );
    entryOf.set(categoryId, e.id);
  }
  for (const l of lines) {
    await c.query(
      'insert into fa.depreciation (company_id, asset_id, period, amount, journal_entry_id) values ($1,$2,$3,$4,$5)',
      [x.companyId, l.assetId, x.period, l.amount.toFixed(), entryOf.get(l.categoryId) ?? null],
    );
  }
  const total = lines.reduce((t, l) => t.plus(l.amount), new Decimal(0));
  return {
    period: x.period,
    assets: lines.length,
    total: total.toFixed(),
    replayed: false,
    behind,
  };
}
