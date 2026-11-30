import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '@erp4/kernel';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { setupBooks } from './db/provision.ts';

/**
 * Open sign-up (migration 0075): a stranger gets a person and a demo company of their own, and
 * nothing of anyone else. Checked through the runtime role, the way the server reads data.
 */

let db: TestDb;
let seed: SeedResult;
let provider: string;

const companiesOf = async (userId: string) =>
  (
    await db.adminPool.query<{ ids: string[] }>(
      `select coalesce(array_agg(company_id), '{}') as ids from core.user_role where user_id = $1`,
      [userId],
    )
  ).rows[0]?.ids ?? [];

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  provider = (
    await db.adminPool.query<{ id: string }>(
      `insert into core.auth_provider (kind, label, issuer, client_id, client_secret_sealed, created_by)
       values ('google', 'Google', 'https://accounts.google.com', 'cid', 'sealed', $1) returning id`,
      [seed.users.owner],
    )
  ).rows[0]?.id as string;
});
afterAll(async () => {
  await db.drop();
});

describe('open sign-up', () => {
  let stranger: { user_id: string; company_id: string };

  it('gives a stranger a person who owns only a new demo company', async () => {
    const r = await db.pool.connect();
    try {
      await r.query('set role erp4_app');
      stranger = (
        await r.query<{ user_id: string; company_id: string }>(
          'select * from core.signup_self($1,$2,$3,$4,$5)',
          [provider, 'google-sub-1', 'stranger@gmail.com', 'Stranger', 'en'],
        )
      ).rows[0] as { user_id: string; company_id: string };
    } finally {
      r.release();
    }
    expect(stranger.user_id).toBeTruthy();
    expect(await companiesOf(stranger.user_id)).toEqual([stranger.company_id]);
    const co = (
      await db.adminPool.query(
        'select name_en, name_he, demo, country, functional_currency from core.company where id = $1',
        [stranger.company_id],
      )
    ).rows[0];
    expect(co).toEqual({
      name_en: 'Demo Company',
      name_he: 'חברת הדגמה',
      demo: 'en',
      country: 'US',
      functional_currency: 'USD',
    });
    // The books of the demo company are set up as the new person, under row-level security.
    await withSession(
      db.pool,
      { principalId: stranger.user_id, companyIds: [stranger.company_id] },
      (c) => setupBooks(c, stranger.company_id, 'USD'),
    );
  });

  it('never makes a second person for a known e-mail or identity', async () => {
    const owner = (
      await db.adminPool.query<{ email: string }>(
        'select email::text from core.app_user where id = $1',
        [seed.users.owner],
      )
    ).rows[0]?.email as string;
    const c = await db.pool.connect();
    try {
      await c.query('set role erp4_app');
      const same = await c.query('select * from core.signup_self($1,$2,$3,$4,$5)', [
        provider,
        'google-sub-2',
        owner.toUpperCase(),
        'x',
        'en',
      ]);
      expect(same.rows).toHaveLength(0);
      const again = await c.query('select * from core.signup_self($1,$2,$3,$4,$5)', [
        provider,
        'google-sub-1',
        'other@gmail.com',
        'x',
        'en',
      ]);
      expect(again.rows).toHaveLength(0);
    } finally {
      c.release();
    }
  });

  it("does not see or touch another company's data, even when it names that company", async () => {
    // The session the server builds for this person lists only their own company.
    const own = await companiesOf(stranger.user_id);
    expect(own).not.toContain(seed.companies.il);
    // Even a session that claims the other company sees nothing of it: rows are filtered by the
    // person's companies (RLS), and writes into it are refused.
    await withSession(db.pool, { principalId: stranger.user_id, companyIds: own }, async (c) => {
      const seen = await c.query<{ id: string }>('select id from core.company');
      expect(seen.rows.map((r) => r.id)).toEqual([stranger.company_id]);
      const accounts = await c.query('select 1 from ledger.account where company_id = $1', [
        seed.companies.il,
      ]);
      expect(accounts.rows).toHaveLength(0);
      const people = await c.query('select 1 from core.user_role where company_id = $1', [
        seed.companies.il,
      ]);
      expect(people.rows).toHaveLength(0);
    });
    await expect(
      withSession(db.pool, { principalId: stranger.user_id, companyIds: own }, (c) =>
        c.query(
          `insert into core.user_role (user_id, role_id, company_id)
           select $1, id, $2 from core.role where key = 'owner'`,
          [stranger.user_id, seed.companies.il],
        ),
      ),
    ).rejects.toThrow();
  });

  it('is not an installation admin: cannot see or change how anyone logs in', async () => {
    const c = await db.pool.connect();
    try {
      await c.query('set role erp4_app');
      await expect(
        c.query('select * from core.auth_provider_list($1)', [stranger.user_id]),
      ).rejects.toThrow(/only an owner manages login/);
    } finally {
      await c.query('reset role');
      c.release();
    }
  });

  it('keeps a sign-up record that only the installation admin can read', async () => {
    const c = await db.pool.connect();
    try {
      await c.query('set role erp4_app');
      await c.query('select core.signup_log_put($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [
        stranger.user_id,
        'stranger@gmail.com',
        'Stranger',
        null,
        null,
        'en',
        'google',
        'payables',
        JSON.stringify({ utm_source: 'facebook', utm_campaign: 'group-1' }),
        '203.0.113.9',
        'test-agent',
      ]);
      // A plain person (the stranger) is refused.
      await expect(
        c.query('select * from core.signup_list($1,$2)', [stranger.user_id, 10]),
      ).rejects.toThrow(/only the installation admin/);
      // The table itself is closed to the runtime role.
      await expect(c.query('select * from core.signup_log')).rejects.toThrow();
    } finally {
      await c.query('reset role');
      c.release();
    }
    await db.adminPool.query('update core.app_user set install_admin = true where id = $1', [
      seed.users.owner,
    ]);
    const c2 = await db.pool.connect();
    try {
      await c2.query('set role erp4_app');
      const rows = (
        await c2.query<{ email: string; edition: string; source: Record<string, string> }>(
          'select * from core.signup_list($1,$2)',
          [seed.users.owner, 10],
        )
      ).rows;
      expect(rows[0]).toMatchObject({
        email: 'stranger@gmail.com',
        edition: 'payables',
        source: { utm_source: 'facebook', utm_campaign: 'group-1' },
      });
    } finally {
      await c2.query('reset role');
      c2.release();
    }
  });

  it('gives a demo company in the other language once, and only to someone with a demo', async () => {
    const as = <T>(user: string, sql: string, args: unknown[]) =>
      withSession(
        db.pool,
        { principalId: user, companyIds: [stranger.company_id] },
        async (c) => (await c.query<T & object>(sql, args)).rows[0],
      );
    type Made = { company_id: string; created: boolean };
    const he = await as<Made>(stranger.user_id, 'select * from core.demo_for_lang($1,$2)', [
      stranger.user_id,
      'he',
    ]);
    expect(he?.created).toBe(true);
    const co = (
      await db.adminPool.query(
        'select demo, country, functional_currency from core.company where id = $1',
        [he?.company_id],
      )
    ).rows[0];
    expect(co).toEqual({ demo: 'he', country: 'IL', functional_currency: 'ILS' });
    expect(await companiesOf(stranger.user_id)).toContain(he?.company_id);
    // Again: the same company, nothing new. And English is the demo they already have.
    expect(
      await as<Made>(stranger.user_id, 'select * from core.demo_for_lang($1,$2)', [
        stranger.user_id,
        'he',
      ]),
    ).toEqual({ company_id: he?.company_id, created: false });
    expect(
      await as<Made>(stranger.user_id, 'select * from core.demo_for_lang($1,$2)', [
        stranger.user_id,
        'en',
      ]),
    ).toEqual({ company_id: stranger.company_id, created: false });
    // Not for someone else, and not for a person without a demo company.
    await expect(
      as(stranger.user_id, 'select * from core.demo_for_lang($1,$2)', [seed.users.owner, 'he']),
    ).rejects.toThrow(/only for yourself/);
    await expect(
      withSession(
        db.pool,
        { principalId: seed.users.owner, companyIds: [seed.companies.il] },
        (c) => c.query('select * from core.demo_for_lang($1,$2)', [seed.users.owner, 'en']),
      ),
    ).rejects.toThrow(/no demo company/);
  });

  it('lets a person create a company of their own, and only for themselves', async () => {
    const id = await withSession(
      db.pool,
      { principalId: stranger.user_id, companyIds: [stranger.company_id] },
      async (c) =>
        (
          await c.query<{ id: string }>(
            "select core.company_create_self($1, 'Stranger Trading', 'US', 'USD', null) as id",
            [stranger.user_id],
          )
        ).rows[0]?.id as string,
    );
    // Their two demo companies (English and Hebrew, from the test above) and the new one.
    expect(await companiesOf(stranger.user_id)).toHaveLength(3);
    expect(await companiesOf(stranger.user_id)).toEqual(
      expect.arrayContaining([stranger.company_id, id]),
    );
    const co = (await db.adminPool.query('select demo from core.company where id = $1', [id]))
      .rows[0];
    expect(co).toEqual({ demo: null });
    await withSession(db.pool, { principalId: stranger.user_id, companyIds: [id] }, (c) =>
      setupBooks(c, id, 'USD'),
    );
    // Not for someone else.
    await expect(
      withSession(
        db.pool,
        { principalId: stranger.user_id, companyIds: [stranger.company_id] },
        (c) =>
          c.query("select core.company_create_self($1, 'X', 'US', 'USD', null)", [
            seed.users.owner,
          ]),
      ),
    ).rejects.toThrow(/only for yourself/);
  });
});
