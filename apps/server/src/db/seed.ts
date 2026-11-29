import pg from 'pg';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { setupCompanyLedger } from '@erp4/ledger';
import { setupPurchasing } from '@erp4/purchasing';
import { setupSales } from '@erp4/sales';
import { seedSynthetic } from '@erp4/testing';

/** Loads synthetic demo data (no real people or companies). Run as the owner: pnpm db:seed */
const url = process.env['DATABASE_OWNER_URL'] ?? process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_URL is required');
const pool = new pg.Pool({ connectionString: url, max: 1 });
const r = await seedSynthetic(pool);
const c = await pool.connect();
try {
  await c.query('begin');
  const year = new Date().getUTCFullYear();
  const acc = await setupCompanyLedger(c, {
    companyId: r.companies.il,
    functionalCurrency: 'ILS',
    year,
  });
  const a = (code: string) => acc.get(code) as string;
  await setupAr(c, r.companies.il, {
    ar: a('1300'),
    arForeign: a('1310'),
    sales: a('4100'),
    outputVat: a('2200'),
  });
  await setupAp(c, r.companies.il, {
    ap: a('2100'),
    apForeign: a('2110'),
    inputVat: a('1500'),
    nondeductibleVat: a('6150'),
    withholding: a('2300'),
  });
  await setupInventory(c, r.companies.il, {
    inventory: a('1400'),
    adjustment: a('5150'),
    assembly: a('1450'),
  });
  await setupPurchasing(c, r.companies.il, { grni: a('2150'), priceVariance: a('5150') });
  await setupSales(c, r.companies.il, { cogs: a('5100') });
  await c.query('commit');
} catch (err) {
  await c.query('rollback');
  throw err;
} finally {
  c.release();
}
await pool.end();
console.log(
  'Seeded demo companies, users, chart of accounts, AR, AP, inventory, purchasing and sales:',
  r,
);
