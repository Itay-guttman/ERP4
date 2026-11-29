import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { canonicalJson } from './canonical-json.ts';
import { normalizeUuid } from './session.ts';

export const GENESIS_HASH = '0'.repeat(64);

export interface AuditRecord {
  principalType: 'user' | 'agent' | 'service';
  principalId: string;
  onBehalfOf?: string | undefined;
  companyId?: string | undefined;
  command: string;
  entity?: string | undefined;
  recordId?: string | undefined;
  payloadHash: string;
  before?: unknown;
  after?: unknown;
  correlationId?: string | undefined;
  aiProvider?: string | undefined;
  aiModel?: string | undefined;
  promptRef?: string | undefined;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Fields covered by the hash, in a fixed shape. The app sets ts, so it is hashed too. */
function hashBody(r: AuditRecord, id: string, ts: string): string {
  return canonicalJson({
    id,
    ts,
    principalType: r.principalType,
    principalId: r.principalId,
    onBehalfOf: r.onBehalfOf ?? null,
    companyId: r.companyId ?? null,
    command: r.command,
    entity: r.entity ?? null,
    recordId: r.recordId ?? null,
    payloadHash: r.payloadHash,
    before: r.before ?? null,
    after: r.after ?? null,
    correlationId: r.correlationId ?? null,
    aiProvider: r.aiProvider ?? null,
    aiModel: r.aiModel ?? null,
    promptRef: r.promptRef ?? null,
  });
}

const optUuid = (v: string | undefined, f: string): string | undefined =>
  v === undefined ? undefined : normalizeUuid(v, f);
/** JSON round trip, so the hashed value is exactly what jsonb stores and returns. */
const asJson = (v: unknown): unknown =>
  v === undefined ? undefined : JSON.parse(JSON.stringify(v));

/** Appends one audit row chained to the previous one. Call inside the command's transaction. */
export async function appendAudit(client: PoolClient, input: AuditRecord): Promise<string> {
  const r: AuditRecord = {
    ...input,
    principalId: normalizeUuid(input.principalId, 'principalId'),
    onBehalfOf: optUuid(input.onBehalfOf, 'onBehalfOf'),
    companyId: optUuid(input.companyId, 'companyId'),
    correlationId: optUuid(input.correlationId, 'correlationId'),
    before: asJson(input.before),
    after: asJson(input.after),
  };
  // Lock the single chain head: serializes appends, so the chain never forks.
  const head = await client.query<{ row_hash: string }>(
    'select row_hash from audit.chain_head where id = 1 for update',
  );
  const prev = head.rows[0]?.row_hash ?? GENESIS_HASH;
  const id = randomUUID();
  const ts = new Date().toISOString();
  const rowHash = sha256(prev + hashBody(r, id, ts));
  await client.query(
    `insert into audit.command_log (id, ts, principal_type, principal_id, on_behalf_of, company_id, command,
       entity, record_id, payload_hash, before, after, correlation_id, ai_provider, ai_model, prompt_ref,
       prev_hash, row_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [
      id,
      ts,
      r.principalType,
      r.principalId,
      r.onBehalfOf ?? null,
      r.companyId ?? null,
      r.command,
      r.entity ?? null,
      r.recordId ?? null,
      r.payloadHash,
      r.before === undefined ? null : JSON.stringify(r.before),
      r.after === undefined ? null : JSON.stringify(r.after),
      r.correlationId ?? null,
      r.aiProvider ?? null,
      r.aiModel ?? null,
      r.promptRef ?? null,
      prev,
      rowHash,
    ],
  );
  await client.query('update audit.chain_head set row_hash = $1 where id = 1', [rowHash]);
  return id;
}

interface AuditRow {
  seq: string;
  id: string;
  ts: Date;
  principal_type: AuditRecord['principalType'];
  principal_id: string;
  on_behalf_of: string | null;
  company_id: string | null;
  command: string;
  entity: string | null;
  record_id: string | null;
  payload_hash: string;
  before: unknown;
  after: unknown;
  correlation_id: string | null;
  ai_provider: string | null;
  ai_model: string | null;
  prompt_ref: string | null;
  prev_hash: string;
  row_hash: string;
}

/**
 * Recomputes the whole chain as the owner (not under RLS). Returns the seq of the first
 * broken row, or null if intact. Also checks that the chain head matches the last row,
 * which catches truncation of the tail.
 */
export async function verifyAuditChain(pool: Pool): Promise<string | null> {
  // One snapshot for the log and the head, so a concurrent append is never misread as tampering.
  const client = await pool.connect();
  try {
    await client.query('begin isolation level repeatable read read only');
    const { rows } = await client.query<AuditRow>('select * from audit.command_log order by seq');
    const head = await client.query<{ row_hash: string }>(
      'select row_hash from audit.chain_head where id = 1',
    );
    await client.query('commit');
    let prev = GENESIS_HASH;
    for (const row of rows) {
      const rec: AuditRecord = {
        principalType: row.principal_type,
        principalId: row.principal_id,
        onBehalfOf: row.on_behalf_of ?? undefined,
        companyId: row.company_id ?? undefined,
        command: row.command,
        entity: row.entity ?? undefined,
        recordId: row.record_id ?? undefined,
        payloadHash: row.payload_hash,
        before: row.before ?? undefined,
        after: row.after ?? undefined,
        correlationId: row.correlation_id ?? undefined,
        aiProvider: row.ai_provider ?? undefined,
        aiModel: row.ai_model ?? undefined,
        promptRef: row.prompt_ref ?? undefined,
      };
      const ts = row.ts.toISOString();
      if (row.prev_hash !== prev || row.row_hash !== sha256(prev + hashBody(rec, row.id, ts))) {
        return row.seq;
      }
      prev = row.row_hash;
    }
    if (head.rows[0]?.row_hash !== prev) return 'head';
    return null;
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
