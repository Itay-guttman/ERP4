import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  ensureRuntimeRole,
  ensureStudioLogin,
  migrateAll,
} from '../../../apps/server/src/db/migrate.ts';

const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://erp4:erp4@localhost:5432/erp4_dev';

const RUNTIME_PASSWORD = 'erp4-runtime-test-only';

export interface TestDb {
  url: string;
  /** Runtime pool (erp4_runtime): what the server uses. Use with withSession. */
  pool: pg.Pool;
  /** Owner pool: setup and assertions only. */
  adminPool: pg.Pool;
  /** Studio pool (erp4_studio): applies changesets. */
  studioPool: pg.Pool;
  drop: () => Promise<void>;
}

/** Creates a fresh, fully migrated database for one test file and drops it afterwards. */
export async function createTestDb(): Promise<TestDb> {
  const name = `erp4_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(BASE_URL);
  url.pathname = `/${name}`;
  await migrateAll(url.toString());
  await ensureRuntimeRole(url.toString(), RUNTIME_PASSWORD);
  const runtime = new URL(url.toString());
  runtime.username = 'erp4_runtime';
  runtime.password = RUNTIME_PASSWORD;
  const pool = new pg.Pool({ connectionString: runtime.toString(), max: 4 });
  const adminPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  await ensureStudioLogin(url.toString(), RUNTIME_PASSWORD);
  const studio = new URL(url.toString());
  studio.username = 'erp4_studio';
  studio.password = RUNTIME_PASSWORD;
  const studioPool = new pg.Pool({ connectionString: studio.toString(), max: 2 });
  // Dropping the database terminates idle connections; that is expected, not a test failure.
  for (const p of [pool, adminPool, studioPool]) p.on('error', () => undefined);
  return {
    url: url.toString(),
    pool,
    adminPool,
    studioPool,
    drop: async () => {
      await pool.end();
      await adminPool.end();
      await studioPool.end();
      // Closed pools' server processes take a moment to exit, and they belong to other roles, so
      // "with (force)" may not end them: retry a normal drop while they finish.
      const c = new pg.Client({ connectionString: BASE_URL });
      await c.connect();
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            await c.query(`drop database if exists ${name}`);
            break;
          } catch (err) {
            if ((err as { code?: string }).code !== '55006' || attempt >= 50) throw err;
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      } finally {
        await c.end();
      }
    },
  };
}

export { seedSynthetic, type SeedResult } from './seed.ts';
