import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { open, seal, withSession } from '@erp4/kernel';
import { NetSuiteError, readAll, testConnection, type NetSuiteAuth } from './suiteql.ts';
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

const MODULE = 'migrate-netsuite';
const fail = (status: number, message: string) =>
  Object.assign(new Error(message), { statusCode: status });
const scoped = (a: Actor, companyId: string) => {
  if (!a.companyIds.map((x) => x.toLowerCase()).includes(companyId.toLowerCase()))
    throw fail(403, 'forbidden');
};
const asFail = (err: unknown) => {
  if (err instanceof NetSuiteError) throw fail(422, err.message);
  throw err;
};

const connectInput = z.object({
  companyId: z.uuid(),
  accountId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,40}$/, 'the NetSuite account ID, e.g. 1234567 or 1234567_SB1'),
  clientId: z.string().min(1).max(200),
  certificateId: z.string().min(1).max(200),
  algorithm: z.enum(['PS256', 'ES256']).default('PS256'),
  privateKey: z
    .string()
    .min(100)
    .max(10_000)
    .refine((k) => k.includes('PRIVATE KEY'), 'a PEM private key'),
});
const importInput = z.object({
  companyId: z.uuid(),
  plan: z.enum(PLANS.map((p) => p.key) as [string, ...string[]]),
  dryRun: z.boolean().default(true),
  limit: z.number().int().min(1).max(50_000).default(50_000),
});

async function connection(runtime: Pool, a: Actor, companyId: string): Promise<NetSuiteAuth> {
  const r = await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
    c.query<{
      account_id: string;
      client_id: string;
      certificate_id: string;
      algorithm: 'PS256' | 'ES256';
      private_key_sealed: string;
    }>(
      'select account_id, client_id, certificate_id, algorithm, private_key_sealed from ns.connection where company_id = $1',
      [companyId],
    ),
  );
  const row = r.rows[0];
  if (!row) throw fail(422, 'connect to NetSuite first');
  return {
    accountId: row.account_id,
    clientId: row.client_id,
    certificateId: row.certificate_id,
    algorithm: row.algorithm,
    privateKeyPem: open(row.private_key_sealed),
  };
}

/** NetSuite connector: read NetSuite with SuiteQL and import through the migration engine. */
export async function register(app: FastifyInstance, deps: ServerDeps): Promise<void> {
  const { runtime, catalog } = deps;

  catalog.addCommand({
    name: 'netsuite.connect',
    module: MODULE,
    summary:
      'Save the NetSuite account and OAuth 2.0 client-credentials integration (client ID, certificate ID, private key; people only; stored encrypted) and test them.',
    input: connectInput,
    operationKey: false,
    execute: async (raw, body) => {
      const a = raw as Actor;
      if (a.agent) throw fail(403, 'a person connects to NetSuite');
      const x = connectInput.parse(body);
      scoped(a, x.companyId);
      const auth: NetSuiteAuth = {
        accountId: x.accountId,
        clientId: x.clientId,
        certificateId: x.certificateId,
        algorithm: x.algorithm,
        privateKeyPem: x.privateKey,
      };
      await testConnection(auth).catch(asFail);
      await withSession(runtime, { principalId: a.userId, companyIds: a.companyIds }, (c) =>
        c.query(
          `insert into ns.connection (company_id, account_id, client_id, certificate_id, algorithm, private_key_sealed, updated_by)
           values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (company_id) do update set account_id = excluded.account_id, client_id = excluded.client_id,
             certificate_id = excluded.certificate_id, algorithm = excluded.algorithm,
             private_key_sealed = excluded.private_key_sealed, updated_by = excluded.updated_by, updated_at = now()`,
          [
            x.companyId,
            x.accountId,
            x.clientId,
            x.certificateId,
            x.algorithm,
            seal(x.privateKey),
            a.userId,
          ],
        ),
      );
      return { replayed: false, result: { connected: true } };
    },
  });

  catalog.addCommand({
    name: 'netsuite.import',
    module: MODULE,
    summary: `Import from NetSuite (${PLANS.map((p) => p.key).join(', ')}). dryRun (default) checks every row without writing; re-running never duplicates.`,
    input: importInput,
    operationKey: false,
    execute: async (raw, body, key) => {
      const a = raw as Actor;
      const x = importInput.parse(body);
      scoped(a, x.companyId);
      const plan = PLANS.find((p) => p.key === x.plan);
      if (!plan) throw fail(404, 'unknown plan');
      const auth = await connection(runtime, a, x.companyId);
      const rows = await readAll(auth, plan.query, { limit: x.limit }).catch(asFail);
      if (!rows.length) return { replayed: false, result: { plan: plan.key, rows: 0 } };
      const run = catalog.commands.get('migration.run')?.execute;
      if (!run) throw fail(500, 'migration engine missing');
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
            source: 'netsuite',
            target: plan.target,
            mapping: plan.mapping,
            constants: plan.constants ?? {},
            keyColumn: plan.keyColumn,
            rows: chunk,
            dryRun: x.dryRun,
            fullSet: rows.length < x.limit && rows.length <= 5000,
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
          table: plan.table,
          read: rows.length,
          dryRun: x.dryRun,
          summary: total,
          errors: errors.slice(0, 200),
        },
      };
    },
  });

  app.get('/v1/netsuite/plans', async () =>
    PLANS.map(({ key, table, target, he, en }) => ({ key, table, target, he, en })),
  );
}
