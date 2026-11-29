import type { PoolClient } from 'pg';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { setupCompanyLedger } from '@erp4/ledger';
import { setupPurchasing } from '@erp4/purchasing';
import { setupSales } from '@erp4/sales';

/** A new company's books: chart of accounts and the AR, AP, inventory, purchasing and sales setup. */
export async function setupBooks(
  c: PoolClient,
  companyId: string,
  currency: string,
  year = new Date().getUTCFullYear(),
): Promise<void> {
  const acc = await setupCompanyLedger(c, { companyId, functionalCurrency: currency, year });
  const a = (k: string) => acc.get(k) as string;
  await setupAr(c, companyId, {
    ar: a('1300'),
    arForeign: a('1310'),
    sales: a('4100'),
    outputVat: a('2200'),
  });
  await setupAp(c, companyId, {
    ap: a('2100'),
    apForeign: a('2110'),
    inputVat: a('1500'),
    nondeductibleVat: a('6150'),
    withholding: a('2300'),
  });
  await setupInventory(c, companyId, {
    inventory: a('1400'),
    adjustment: a('5150'),
    assembly: a('1450'),
  });
  await setupPurchasing(c, companyId, { grni: a('2150'), priceVariance: a('5150') });
  await setupSales(c, companyId, { cogs: a('5100') });
}

/**
 * The demo company next to a real one: sample data to try ERP4 on, in the owner's language
 * (American names in English, Israeli names in Hebrew). Its data loads the first time it opens.
 * Running again finds it and changes nothing.
 */
export async function ensureDemoCompany(
  c: PoolClient,
  opts: { realCode: string; lang: 'he' | 'en'; ownerUserId: string; ownerRoleId: string },
): Promise<string> {
  const code = `${opts.realCode.slice(0, 15)}-DEMO`;
  const existing = (
    await c.query<{ id: string }>('select id from core.company where code = $1', [code])
  ).rows[0];
  const he = opts.lang === 'he';
  const id =
    existing?.id ??
    ((
      await c.query<{ id: string }>(
        `insert into core.company (code, name_he, name_en, country, functional_currency, demo)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [
          code,
          he ? 'חברת הדגמה בע"מ' : 'Demo Company',
          he ? 'Demo Company Ltd' : 'Demo Company Inc.',
          he ? 'IL' : 'US',
          he ? 'ILS' : 'USD',
          opts.lang,
        ],
      )
    ).rows[0]?.id as string);
  if (!existing) await setupBooks(c, id, he ? 'ILS' : 'USD');
  await c.query(
    'insert into core.user_role (user_id, role_id, company_id) values ($1,$2,$3) on conflict do nothing',
    [opts.ownerUserId, opts.ownerRoleId, id],
  );
  return id;
}
