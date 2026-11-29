import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../../testing/src/index.ts';
import { withSession } from './session.ts';

let db: TestDb;
let a: string;
let b: string;
const principal = '00000000-0000-4000-8000-000000000001';

beforeAll(async () => {
  db = await createTestDb();
  const r = await db.adminPool.query<{ id: string }>(
    `insert into core.company (code, name_he, name_en, country, functional_currency)
     values ('A', 'חברה א', 'Company A', 'IL', 'ILS'), ('B', 'חברה ב', 'Company B', 'US', 'USD')
     returning id`,
  );
  [a, b] = r.rows.map((x) => x.id) as [string, string];
});

afterAll(async () => {
  await db.drop();
});

describe('row-level security', () => {
  it('runs as the non-superuser runtime role', async () => {
    const role = await withSession(db.pool, { principalId: principal, companyIds: [a] }, (c) =>
      c.query<{ r: string; su: boolean }>(
        'select current_user as r, (select rolsuper from pg_roles where rolname = current_user) as su',
      ),
    );
    expect(role.rows[0]).toEqual({ r: 'erp4_app', su: false });
  });

  it('company A session cannot read company B', async () => {
    const rows = await withSession(db.pool, { principalId: principal, companyIds: [a] }, (c) =>
      c.query<{ code: string }>('select code from core.company order by code'),
    );
    expect(rows.rows.map((r) => r.code)).toEqual(['A']);
  });

  it('RESET ROLE inside a session gains nothing: the login role has no privileges', async () => {
    await expect(
      withSession(db.pool, { principalId: principal, companyIds: [a] }, async (c) => {
        await c.query('reset role');
        return c.query('select code from core.company');
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it('a session with no companies sees nothing', async () => {
    const rows = await withSession(db.pool, { principalId: principal, companyIds: [] }, (c) =>
      c.query('select 1 from core.company'),
    );
    expect(rows.rowCount).toBe(0);
  });

  it('cannot write a user_role row for a company outside the session', async () => {
    const u = await db.adminPool.query<{ id: string }>(
      "insert into core.app_user (email, display_name) values ('x@example.test', 'X') returning id",
    );
    const role = await db.adminPool.query<{ id: string }>(
      "insert into core.role (key, label_he, label_en) values ('acct', 'הנהלת חשבונות', 'Accounting') returning id",
    );
    await expect(
      withSession(db.pool, { principalId: principal, companyIds: [a] }, (c) =>
        c.query('insert into core.user_role (user_id, role_id, company_id) values ($1, $2, $3)', [
          u.rows[0]?.id,
          role.rows[0]?.id,
          b,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('rejects a malformed company id before touching the database', async () => {
    await expect(
      withSession(db.pool, { principalId: principal, companyIds: ["x'}"] }, async () => 1),
    ).rejects.toThrow(/uuid/);
  });
});
