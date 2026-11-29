import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { setupCompanyLedger } from '@erp4/ledger';
import { setupPurchasing } from '@erp4/purchasing';
import { setupSales } from '@erp4/sales';

/**
 * First run on a new installation: the company, its books (chart of accounts, AR, AP, inventory,
 * purchasing, sales), and its owner, who is the installation admin. No password passes through
 * here: it prints a one-time link (72 hours) where the owner sets their own password.
 *
 *   DATABASE_OWNER_URL=… node --experimental-strip-types src/db/setup.ts \
 *     --company "Acme Ltd" --email owner@acme.co.il [--name "Dana"] [--vat 514000000] \
 *     [--country IL] [--currency ILS]
 *
 * Running it again with the same company code or e-mail changes nothing that exists.
 */
const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const company = arg('company')?.trim();
const email = arg('email')?.trim().toLowerCase();
const name = arg('name')?.trim() || email?.split('@')[0] || 'Owner';
const vat = arg('vat')?.trim() || null;
const country = (arg('country') ?? 'IL').toUpperCase();
const currency = (arg('currency') ?? (country === 'IL' ? 'ILS' : 'USD')).toUpperCase();
if (!company || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error(
    'usage: setup --company "<name>" --email <owner e-mail> [--vat …] [--country IL] [--currency ILS]',
  );
  process.exit(1);
}
if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z]{3}$/.test(currency)) {
  console.error('country is two letters (IL), currency three (ILS)');
  process.exit(1);
}
const url = process.env['DATABASE_OWNER_URL'] ?? process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_OWNER_URL is required');
const base = (process.env['ERP4_PUBLIC_URL'] ?? 'http://localhost:3000').replace(/\/$/, '');
const code =
  company
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'MAIN';

const pool = new pg.Pool({ connectionString: url, max: 1 });
const c = await pool.connect();
let link: string;
try {
  await c.query('begin');
  const roles = await c.query<{ id: string; key: string }>(
    `insert into core.role (key, label_he, label_en)
     values ('owner', 'בעלים', 'Owner'), ('accountant', 'מנהל/ת חשבונות', 'Accountant'), ('member', 'משתמש', 'Member')
     on conflict (key) do update set label_en = excluded.label_en returning id, key`,
  );
  const owner = roles.rows.find((r) => r.key === 'owner')?.id as string;
  const existing = (
    await c.query<{ id: string }>('select id from core.company where code = $1', [code])
  ).rows[0];
  const companyId =
    existing?.id ??
    ((
      await c.query<{ id: string }>(
        `insert into core.company (code, name_he, name_en, country, functional_currency, vat_id, legal_id)
         values ($1,$2,$2,$3,$4,$5,$5) returning id`,
        [code, company, country, currency, vat],
      )
    ).rows[0]?.id as string);
  const userId = (
    await c.query<{ id: string }>(
      `insert into core.app_user (email, display_name, locale, install_admin) values ($1,$2,$3,true)
       on conflict (email) do update set install_admin = true returning id`,
      [email, name, country === 'IL' ? 'he' : 'en'],
    )
  ).rows[0]?.id as string;
  await c.query(
    'insert into core.user_role (user_id, role_id, company_id) values ($1,$2,$3) on conflict do nothing',
    [userId, owner, companyId],
  );
  if (!existing) {
    const acc = await setupCompanyLedger(c, {
      companyId,
      functionalCurrency: currency,
      year: new Date().getUTCFullYear(),
    });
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
  const token = randomBytes(32).toString('base64url');
  await c.query('delete from core.auth_reset where user_id = $1 and used_at is null', [userId]);
  await c.query(
    "insert into core.auth_reset (token_hash, user_id, expires_at) values ($1,$2, now() + interval '72 hours')",
    [createHash('sha256').update(token).digest('hex'), userId],
  );
  link = `${base}/?set_password=${token}`;
  await c.query('commit');
  console.log(
    `${existing ? 'Company exists' : 'Company created'}: ${company} (${code}), owner ${email}`,
  );
} catch (err) {
  await c.query('rollback');
  throw err;
} finally {
  c.release();
  await pool.end();
}
console.log('\nOpen this link to set your password and log in (valid for 72 hours, once):');
console.log(link);
