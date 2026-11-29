import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.drop();
});

describe('ERP4 Custom modules (ADR-0009)', () => {
  it('loads the regulation pack by default and skips it when disabled', async () => {
    const on = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
    expect((await on.inject({ method: 'GET', url: '/v1/reg-il/status' })).statusCode).toBe(200);
    await on.close();
    process.env['ERP4_CUSTOM_MODULES'] = '';
    try {
      const off = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
      expect((await off.inject({ method: 'GET', url: '/v1/reg-il/status' })).statusCode).toBe(404);
      await off.close();
    } finally {
      delete process.env['ERP4_CUSTOM_MODULES'];
    }
  });
});
