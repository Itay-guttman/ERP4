import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSession } from '../../kernel/src/session.ts';
import { createTestDb, type TestDb } from './index.ts';
import { seedSynthetic } from './seed.ts';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.drop();
});

describe('synthetic seed', () => {
  it('is idempotent and gives the accountant only the Israeli company', async () => {
    const first = await seedSynthetic(db.adminPool);
    const second = await seedSynthetic(db.adminPool);
    expect(second).toEqual(first);
    const seen = await withSession(
      db.pool,
      { principalId: first.users.accountant, companyIds: [first.companies.il] },
      (c) => c.query<{ code: string }>('select code from core.company'),
    );
    expect(seen.rows.map((r) => r.code)).toEqual(['DEMO-IL']);
  });
});
