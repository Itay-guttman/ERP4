import type { Pool } from 'pg';

function pick<T extends Record<string, string>>(rows: T[], key: keyof T, value: string): string {
  const row = rows.find((r) => r[key] === value);
  if (!row?.['id']) throw new Error(`seed: missing ${String(key)}=${value}`);
  return row['id'];
}

/** Synthetic demo data: an Israeli distributor with a US subsidiary. No real people or companies. */
export interface SeedResult {
  companies: { il: string; us: string };
  users: { owner: string; accountant: string };
}

export async function seedSynthetic(pool: Pool): Promise<SeedResult> {
  const c = await pool.query<{ id: string; code: string }>(
    `insert into core.company (code, name_he, name_en, country, functional_currency, vat_id)
     values ('DEMO-IL', 'הדגמה יבוא והפצה בע"מ', 'Demo Import & Distribution Ltd', 'IL', 'ILS', '000000018'),
            ('DEMO-US', 'הדגמה ארה"ב', 'Demo US Inc', 'US', 'USD', null)
     on conflict (code) do update set name_en = excluded.name_en
     returning id, code`,
  );
  const il = pick(c.rows, 'code', 'DEMO-IL');
  const us = pick(c.rows, 'code', 'DEMO-US');
  await pool.query('update core.company set parent_id = $1 where id = $2', [il, us]);
  const u = await pool.query<{ id: string; email: string }>(
    `insert into core.app_user (email, display_name, locale)
     values ('owner@demo.test', 'בעלים לדוגמה', 'he'), ('accountant@demo.test', 'Demo Accountant', 'en')
     on conflict (email) do update set display_name = excluded.display_name
     returning id, email`,
  );
  const owner = pick(u.rows, 'email', 'owner@demo.test');
  const accountant = pick(u.rows, 'email', 'accountant@demo.test');
  const roles = await pool.query<{ id: string; key: string }>(
    `insert into core.role (key, label_he, label_en)
     values ('owner', 'בעלים', 'Owner'), ('accountant', 'מנהל/ת חשבונות', 'Accountant')
     on conflict (key) do update set label_en = excluded.label_en
     returning id, key`,
  );
  const roleId = (k: string): string => pick(roles.rows, 'key', k);
  await pool.query(
    `insert into core.user_role (user_id, role_id, company_id)
     values ($1, $3, $5), ($1, $3, $6), ($2, $4, $5)
     on conflict do nothing`,
    [owner, accountant, roleId('owner'), roleId('accountant'), il, us],
  );
  return { companies: { il, us }, users: { owner, accountant } };
}
