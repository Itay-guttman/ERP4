import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { open, seal, withSession } from '@erp4/kernel';
import { PriorityError, readAll, testConnection, type PriorityAuth } from './odata.ts';
import { PLANS } from './plans.ts';

/** Server parts this module uses (structural; core never depends on Custom code). */
interface Actor {
  userId: string;
  companyIds: string[];
  agent?: unknown;
}
interface CommandEntry {
  execute?: (
    actor: unknown,
    body: Record<string, unknown>,
    key: string,
  ) => Promise<{ replayed: boolean; result?: unknown }>;
}
interface ServerDeps {
  runtime: Pool;
  catalog: {
    commands: Map<string, CommandEntry>;
    addCommand: (e: {
      name: string;
      module: string;
      summary: string;
      input: z.ZodType;
      operationKey: boolean;
      execute: (
        actor: unknown,
        body: Record<string, unknown>,
        key: string,
      ) => Promise<{ replayed: boolean }>;
    }) => void;
  };
}

const MODULE = 'migrate-priority';
const fail = (status: number, message: string) =>
  Object.assign(new Error(message), { statusCode: status });
const scoped = (a: Actor, companyId: string) => {
  if (!a.companyIds.map((x) => x.toLowerCase()).includes(companyId.toLowerCase()))
    throw fail(403, 'forbidden');
};
const asFail = (err: unknown) => {
  if (err instanceof PriorityError) throw fail(422, err.message);
  throw err;
};

const connectInput = z.object({
  companyId: z.uuid(),
  serviceRoot: z.url().refine((u) => u.startsWith('https://'), 'https only'),
  auth: z.enum(['basic', 'token']),
  username: z.string().min(1).max(200).optional(),
  secret: z.string().min(1).max(2000),
});
const importInput = z.object({
  companyId: z.uuid(),
  plan: z.enum(PLANS.map((p) => p.key) as [string, ...string[]]),
  dryRun: z.boolean().default(true),
  limit: z.number().int().min(1).max(50_000).default(50_000),
});

async function connection(runtime: Pool, a: Actor, companyId: string) {
  const r = await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
    c.query<{
      service_root: string;
      auth: 'basic' | 'token';
      username: string | null;
      secret_sealed: string;
    }>(
      'select service_root, auth, username, secret_sealed from prio.connection where company_id = $1',
      [companyId],
    ),
  );
  const row = r.rows[0];
  if (!row) throw fail(422, 'connect to Priority first');
  const auth: PriorityAuth = {
    kind: row.auth,
    secret: open(row.secret_sealed),
    ...(row.username ? { username: row.username } : {}),
  };
  return { root: row.service_root, auth };
}

/** Priority connector: read Priority over its REST API and import through the migration engine. */
export async function register(app: FastifyInstance, deps: ServerDeps): Promise<void> {
  const { runtime, catalog } = deps;

  catalog.addCommand({
    name: 'priority.connect',
    module: MODULE,
    summary:
      'Save the Priority REST API address and credentials (people only; stored encrypted) and test them.',
    input: connectInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      if (a.agent) throw fail(403, 'a person connects to Priority');
      const x = connectInput.parse(body);
      scoped(a, x.companyId);
      const auth: PriorityAuth = {
        kind: x.auth,
        secret: x.secret,
        ...(x.username ? { username: x.username } : {}),
      };
      await testConnection(x.serviceRoot, auth).catch(asFail);
      await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
        c.query(
          `insert into prio.connection (company_id, service_root, auth, username, secret_sealed, updated_by) values ($1,$2,$3,$4,$5,$6)
           on conflict (company_id) do update set service_root = excluded.service_root, auth = excluded.auth, username = excluded.username,
             secret_sealed = excluded.secret_sealed, updated_by = excluded.updated_by, updated_at = now()`,
          [x.companyId, x.serviceRoot, x.auth, x.username ?? null, seal(x.secret), a.userId],
        ),
      );
      return { replayed: false, result: { connected: true } };
    },
  });

  catalog.addCommand({
    name: 'priority.import',
    module: MODULE,
    summary: `Import from Priority (${PLANS.map((p) => p.key).join(', ')}). dryRun (default) checks every row without writing; re-running never duplicates.`,
    input: importInput,
    operationKey: false,
    execute: async (raw, body, key) => {
      const a = raw as Actor;
      const x = importInput.parse(body);
      scoped(a, x.companyId);
      const plan = PLANS.find((p) => p.key === x.plan);
      if (!plan) throw fail(404, 'unknown plan');
      const { root, auth } = await connection(runtime, a, x.companyId);
      const read = await readAll(root, auth, plan.form, {
        select: plan.select,
        orderby: plan.keyColumn,
        limit: x.limit,
      }).catch(asFail);
      // One row per key: e.g. WAREHOUSES has a row per warehouse and bin (deep-dive §3).
      const rows = [...new Map(read.map((r) => [String(r[plan.keyColumn] ?? ''), r])).values()];
      if (!rows.length) return { replayed: false, result: { plan: plan.key, rows: 0 } };
      const run = catalog.commands.get('migration.run')?.execute;
      if (!run) throw fail(500, 'migration engine missing');
      // The engine takes up to 5,000 rows per call: import in chunks and add up the results.
      const total = { total: 0, valid: 0, created: 0, replayed: 0, failed: 0 };
      const errors: unknown[] = [];
      for (let i = 0; i < rows.length; i += 5000) {
        const chunk = rows
          .slice(i, i + 5000)
          .map((r) =>
            Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v == null ? '' : String(v)])),
          );
        const out = (await run(
          a,
          {
            companyId: x.companyId,
            source: 'priority',
            target: plan.target,
            mapping: plan.mapping,
            constants: plan.constants ?? {},
            keyColumn: plan.keyColumn,
            rows: chunk,
            dryRun: x.dryRun,
            // A read below the limit is the whole table: report keys deleted in Priority.
            fullSet: read.length < x.limit && rows.length <= 5000,
          },
          `${key}:${i}`,
        )) as { result?: { summary: typeof total; errors: { row: number }[] } };
        const sm = out.result?.summary;
        if (sm) for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += sm[k];
        errors.push(...(out.result?.errors ?? []).map((e) => ({ ...e, row: e.row + i })));
      }
      return {
        replayed: false,
        result: {
          plan: plan.key,
          form: plan.form,
          read: rows.length,
          dryRun: x.dryRun,
          summary: total,
          errors: errors.slice(0, 200),
        },
      };
    },
  });

  app.get('/v1/priority/plans', async () =>
    PLANS.map(({ key, form, target, he, en }) => ({ key, form, target, he, en })),
  );
}
