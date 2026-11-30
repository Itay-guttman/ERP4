import type { PoolClient } from 'pg';

/**
 * Synthetic Israeli SMB chart of accounts for a distributor (spec 6, D9). Codes and the
 * unified-file mapping are placeholders until checked against the ITA instructions [VERIFY].
 */
export interface AccountTemplate {
  code: string;
  he: string;
  en: string;
  type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  currency?: string;
  revalue?: boolean;
  control?: 'ar' | 'ap' | 'inventory';
  role?: 'rounding' | 'fx_gain' | 'fx_loss' | 'unrealized_fx' | 'retained_earnings';
}

export const IL_DISTRIBUTOR_COA: AccountTemplate[] = [
  { code: '1100', he: 'קופה', en: 'Cash', type: 'asset' },
  { code: '1200', he: 'בנק - שקלים', en: 'Bank - ILS', type: 'asset', currency: 'ILS' },
  {
    code: '1210',
    he: 'בנק - דולר',
    en: 'Bank - USD',
    type: 'asset',
    currency: 'USD',
    revalue: true,
  },
  {
    code: '1220',
    he: 'בנק - אירו',
    en: 'Bank - EUR',
    type: 'asset',
    currency: 'EUR',
    revalue: true,
  },
  { code: '1300', he: 'לקוחות', en: 'Accounts receivable', type: 'asset', control: 'ar' },
  {
    code: '1310',
    he: 'לקוחות במט"ח',
    en: 'Accounts receivable - foreign',
    type: 'asset',
    control: 'ar',
    revalue: true,
  },
  { code: '1400', he: 'מלאי', en: 'Inventory', type: 'asset', control: 'inventory' },
  { code: '1450', he: 'מעבר הרכבות', en: 'Assembly clearing', type: 'asset' },
  { code: '1500', he: 'מע"מ תשומות', en: 'Input VAT', type: 'asset' },
  {
    code: '2150',
    he: 'סחורה שהתקבלה וטרם חויבה',
    en: 'Goods received not invoiced',
    type: 'liability',
  },
  { code: '6150', he: 'מע"מ שאינו מותר בניכוי', en: 'Non-deductible VAT', type: 'expense' },
  { code: '2100', he: 'ספקים', en: 'Accounts payable', type: 'liability', control: 'ap' },
  {
    code: '2110',
    he: 'ספקים במט"ח',
    en: 'Accounts payable - foreign',
    type: 'liability',
    control: 'ap',
    revalue: true,
  },
  { code: '2200', he: 'מע"מ עסקאות', en: 'Output VAT', type: 'liability' },
  { code: '2300', he: 'ניכוי במקור לשלם', en: 'Withholding tax payable', type: 'liability' },
  { code: '3100', he: 'הון מניות', en: 'Share capital', type: 'equity' },
  {
    code: '3900',
    he: 'עודפים',
    en: 'Retained earnings',
    type: 'equity',
    role: 'retained_earnings',
  },
  { code: '4100', he: 'מכירות', en: 'Sales', type: 'income' },
  { code: '4900', he: 'הפרשי שער - רווח', en: 'FX gain', type: 'income', role: 'fx_gain' },
  { code: '5100', he: 'עלות המכר', en: 'Cost of goods sold', type: 'expense' },
  {
    code: '5150',
    he: 'התאמות מלאי והפרשי מחיר',
    en: 'Inventory adjustments and price variance',
    type: 'expense',
  },
  { code: '5200', he: 'הוצאות יבוא', en: 'Import costs', type: 'expense' },
  { code: '6100', he: 'הוצאות הנהלה', en: 'General and administrative', type: 'expense' },
  { code: '6900', he: 'הפרשי שער - הפסד', en: 'FX loss', type: 'expense', role: 'fx_loss' },
  {
    code: '6910',
    he: 'הפרשי שער לא ממומשים',
    en: 'Unrealized FX',
    type: 'expense',
    role: 'unrealized_fx',
  },
  {
    code: '6990',
    he: 'הפרשי עיגול',
    en: 'Rounding differences',
    type: 'expense',
    role: 'rounding',
  },
];

const normal = (t: AccountTemplate['type']): 'debit' | 'credit' =>
  t === 'asset' || t === 'expense' ? 'debit' : 'credit';

/**
 * Creates a company's ledger: settings, chart of accounts and monthly periods for one year.
 * Idempotent per company. Run inside a session that includes the company.
 */
export async function setupCompanyLedger(
  c: PoolClient,
  opts: {
    companyId: string;
    functionalCurrency: string;
    year: number;
    template?: AccountTemplate[];
  },
): Promise<Map<string, string>> {
  const template = opts.template ?? IL_DISTRIBUTOR_COA;
  const ids = new Map<string, string>();
  // The main name (name_he, which lists, reports and documents show) is Hebrew only for an
  // Israeli company; elsewhere it is the English name, so an English company has no Hebrew.
  const country = (
    await c.query<{ country: string }>('select country from core.company where id = $1', [
      opts.companyId,
    ])
  ).rows[0]?.country;
  const he = country === undefined || country === 'IL';
  for (const a of template) {
    const r = await c.query<{ id: string }>(
      `insert into ledger.account (company_id, code, name_he, name_en, type, normal_balance, currency, revalue,
         is_control, control_module)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (company_id, code) do update set name_en = excluded.name_en returning id`,
      [
        opts.companyId,
        a.code,
        he ? a.he : a.en,
        a.en,
        a.type,
        normal(a.type),
        a.currency ?? null,
        a.revalue ?? false,
        Boolean(a.control),
        a.control ?? null,
      ],
    );
    ids.set(a.code, r.rows[0]?.id as string);
  }
  const role = (name: AccountTemplate['role']) => {
    const a = template.find((t) => t.role === name);
    return a ? (ids.get(a.code) ?? null) : null;
  };
  await c.query(
    `insert into ledger.company_settings (company_id, functional_currency, rounding_account_id, fx_gain_account_id,
       fx_loss_account_id, unrealized_fx_account_id, retained_earnings_account_id)
     values ($1,$2,$3,$4,$5,$6,$7) on conflict (company_id) do nothing`,
    [
      opts.companyId,
      opts.functionalCurrency,
      role('rounding'),
      role('fx_gain'),
      role('fx_loss'),
      role('unrealized_fx'),
      role('retained_earnings'),
    ],
  );
  await openYear(c, opts.companyId, opts.year);
  return ids;
}

/**
 * Opens a fiscal year: its 12 monthly periods (open). Already-existing months are left as they
 * are (a closed month stays closed). Returns how many months were added.
 */
export async function openYear(c: PoolClient, companyId: string, year: number): Promise<number> {
  let added = 0;
  for (let m = 1; m <= 12; m++) {
    const start = `${year}-${String(m).padStart(2, '0')}-01`;
    const r = await c.query(
      `insert into ledger.period (company_id, starts_on, ends_on)
       values ($1, $2::date, ($2::date + interval '1 month' - interval '1 day')::date)
       on conflict (company_id, starts_on) do nothing`,
      [companyId, start],
    );
    added += r.rowCount ?? 0;
  }
  return added;
}

/** Closes a period. Closed periods reject postings and never reopen automatically. */
export async function closePeriod(
  c: PoolClient,
  companyId: string,
  startsOn: string,
  by: string,
): Promise<void> {
  const r = await c.query(
    `update ledger.period set status = 'closed', closed_at = now(), closed_by = $3
     where company_id = $1 and starts_on = $2::date and status <> 'closed'`,
    [companyId, startsOn, by],
  );
  if (!r.rowCount) throw new Error('period not found or already closed');
}
