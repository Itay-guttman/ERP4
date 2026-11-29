import type { Pool, PoolClient } from 'pg';

/** Who is acting, and for which companies. Set per transaction (ADR-0003). */
export interface SessionContext {
  principalId: string;
  companyIds: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Strict uuid check; returns the canonical lowercase form Postgres stores. */
export function normalizeUuid(value: string, field: string): string {
  const v = value.toLowerCase();
  if (!UUID.test(v)) throw new Error(`${field} must be a uuid`);
  return v;
}

/**
 * Runs fn in one transaction as the runtime role erp4_app with the session context set,
 * so Row-Level Security applies. Commits on success, rolls back on error.
 */
export async function withSession<T>(
  pool: Pool,
  ctx: SessionContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const principalId = normalizeUuid(ctx.principalId, 'principalId');
  const companyIds = ctx.companyIds.map((id) => normalizeUuid(id, 'companyId'));
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('begin');
    await client.query('set local role erp4_app');
    await client.query("select set_config('app.principal_id', $1, true)", [principalId]);
    await client.query("select set_config('app.company_ids', $1, true)", [
      `{${companyIds.join(',')}}`,
    ]);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch((e: unknown) => {
      // The connection is unusable; make the pool discard it.
      failure = e instanceof Error ? e : new Error(String(e));
    });
    throw err;
  } finally {
    client.release(failure);
  }
}
