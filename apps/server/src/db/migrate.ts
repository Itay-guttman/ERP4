import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { loadConfig } from '../config.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Core migrations, then those of every installed ERP4 Custom module (`modules/*.custom/migrations`),
 * recorded under the module's folder name so names never collide (ADR-0009).
 */
export async function migrateAll(databaseUrl: string): Promise<string[]> {
  const applied = await migrate(databaseUrl, join(ROOT, 'db/migrations/system'));
  const modules = (await readdir(join(ROOT, 'modules')))
    .filter((d) => d.endsWith('.custom'))
    .sort();
  for (const m of modules) {
    const dir = join(ROOT, 'modules', m, 'migrations');
    const exists = await readdir(dir).then(
      () => true,
      () => false,
    );
    if (exists) applied.push(...(await migrate(databaseUrl, dir, `${m}/`)));
  }
  return applied;
}

/**
 * Applies numbered SQL files from db/migrations/system in order, once each.
 * Each file runs in its own transaction and is recorded in public.schema_migrations.
 */
export async function migrate(databaseUrl: string, dir: string, namespace = ''): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  // One migrator at a time, even if several servers start together.
  await client.query('select pg_advisory_lock(727274)');
  try {
    await client.query(
      'create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    const done = new Set(
      (await client.query<{ name: string }>('select name from public.schema_migrations')).rows.map(
        (r) => r.name,
      ),
    );
    const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const applied: string[] = [];
    for (const file of files) {
      const name = namespace + file;
      if (done.has(name)) continue;
      const sql = await readFile(join(dir, file), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into public.schema_migrations (name) values ($1)', [name]);
        await client.query('commit');
        applied.push(name);
      } catch (err) {
        await client.query('rollback');
        throw new Error(`Migration ${name} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return applied;
  } finally {
    await client.query('select pg_advisory_unlock(727274)').catch(() => undefined);
    await client.end();
  }
}

/**
 * Creates or updates the runtime login role (LOGIN NOINHERIT, member of erp4_app).
 * Run as the owner after migrations. The password comes from the installer's environment.
 */
export async function ensureRuntimeRole(ownerUrl: string, password: string): Promise<void> {
  if (password.length < 12) throw new Error('ERP4_RUNTIME_PASSWORD must be at least 12 characters');
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const lit = (await client.query<{ q: string }>('select quote_literal($1) as q', [password]))
      .rows[0]?.q;
    if (!lit) throw new Error('could not quote password');
    const exists = await client.query("select 1 from pg_roles where rolname = 'erp4_runtime'");
    await client.query(
      exists.rowCount
        ? `alter role erp4_runtime login noinherit password ${lit}`
        : `create role erp4_runtime login noinherit password ${lit}`,
    );
    await client.query('grant erp4_app to erp4_runtime with inherit false, set true');
  } finally {
    await client.end();
  }
}

/** Makes erp4_studio a login with the given password (ADR-0006). Run as the owner. */
export async function ensureStudioLogin(ownerUrl: string, password: string): Promise<void> {
  if (password.length < 12) throw new Error('ERP4_STUDIO_PASSWORD must be at least 12 characters');
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const lit = (await client.query<{ q: string }>('select quote_literal($1) as q', [password]))
      .rows[0]?.q;
    if (!lit) throw new Error('could not quote password');
    await client.query(`alter role erp4_studio login noinherit password ${lit}`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const databaseUrl = process.env['DATABASE_OWNER_URL'] ?? loadConfig().databaseUrl;
  const applied = await migrateAll(databaseUrl);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
  const runtimePassword = process.env['ERP4_RUNTIME_PASSWORD'];
  if (runtimePassword) {
    await ensureRuntimeRole(databaseUrl, runtimePassword);
    console.log('Runtime role erp4_runtime is ready');
  }
  const studioPassword = process.env['ERP4_STUDIO_PASSWORD'];
  if (studioPassword) {
    await ensureStudioLogin(databaseUrl, studioPassword);
    console.log('Studio role erp4_studio is ready');
  }
}
