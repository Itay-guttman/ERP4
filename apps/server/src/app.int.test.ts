import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { migrate } from './db/migrate.ts';

const url = process.env['DATABASE_URL'] ?? 'postgres://erp4:erp4@localhost:5432/erp4_dev';
const pool = new pg.Pool({ connectionString: url, max: 2 });

afterAll(async () => {
  await pool.end();
});

describe('server', () => {
  it('reports healthy when the database is reachable', async () => {
    const app = buildApp(pool);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
  });

  it('reports degraded when the database is unreachable', async () => {
    const bad = new pg.Pool({ connectionString: 'postgres://nobody:x@127.0.0.1:1/none', max: 1 });
    const app = buildApp(bad);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    await bad.end();
  });

  it('applies system migrations idempotently', async () => {
    const dir = fileURLToPath(new URL('../../../db/migrations/system/', import.meta.url));
    await migrate(url, dir);
    expect(await migrate(url, dir)).toEqual([]);
    const { rows } = await pool.query(
      "select count(*)::int as n from information_schema.schemata where schema_name in ('core','meta','ledger','audit','outbox','ext')",
    );
    expect(rows[0].n).toBe(6);
  });
});
