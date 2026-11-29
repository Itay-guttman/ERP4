import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendAudit, canonicalJson, normalizeUuid } from '@erp4/kernel';
import { changesetPlan, type ChangesetPlan, type FieldSpec } from './dsl.ts';
import { generateDdl } from './generate.ts';
import { loadSnapshot } from './snapshot.ts';
import { validatePlan, type ValidationIssue } from './validate.ts';

/**
 * Changeset lifecycle (spec 5.6): propose -> dry-run -> approve -> apply -> rollback.
 * DDL needs the owner role, so these functions take the owner pool; callers must have
 * authorized the actor (API layer) before calling approve/apply/rollback.
 */

export interface ProposeInput {
  title: string;
  source: 'prompt' | 'click' | 'api';
  prompt?: string;
  plan: unknown;
  createdBy: string;
}

export interface ProposeResult {
  id: string | null;
  status: 'validated' | 'rejected';
  issues: ValidationIssue[];
  planHash: string | null;
  baseVersion: number;
  preview: { up: string[]; down: string[] } | null;
}

export class ChangesetStateError extends Error {}

const hashPlan = (plan: ChangesetPlan): string =>
  createHash('sha256').update(canonicalJson(plan)).digest('hex');

/** Runs fn in a transaction; when actorId is given, sets it as the audit principal. */
async function tx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>, actorId?: string): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    if (actorId) {
      await c.query("select set_config('app.principal_id', $1, true)", [
        normalizeUuid(actorId, 'actorId'),
      ]);
    }
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

export async function proposeChangeset(owner: Pool, input: ProposeInput): Promise<ProposeResult> {
  const parsed = changesetPlan.safeParse(input.plan);
  if (!parsed.success) {
    return {
      id: null,
      status: 'rejected',
      issues: parsed.error.issues.map((i) => ({
        op: Number(i.path[1] ?? -1),
        message: `${i.path.join('.')}: ${i.message}`,
      })),
      planHash: null,
      baseVersion: -1,
      preview: null,
    };
  }
  const plan = parsed.data;
  return tx(owner, async (c) => {
    const snap = await loadSnapshot(c);
    const issues = validatePlan(plan, snap);
    const planHash = hashPlan(plan);
    const ddl = issues.length ? null : generateDdl(plan, snap.version + 1);
    const status = issues.length ? 'rejected' : 'validated';
    const row = await c.query<{ id: string }>(
      `insert into meta.changeset (title, source, prompt, plan, plan_hash, base_version, status, ddl_up, ddl_down, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [
        input.title,
        input.source,
        input.prompt ?? null,
        JSON.stringify(plan),
        planHash,
        snap.version,
        status,
        ddl ? JSON.stringify(ddl.up) : null,
        ddl ? JSON.stringify(ddl.down) : null,
        input.createdBy,
      ],
    );
    return {
      id: row.rows[0]?.id ?? null,
      status,
      issues,
      planHash,
      baseVersion: snap.version,
      preview: ddl,
    };
  });
}

interface ChangesetRow {
  id: string;
  plan: ChangesetPlan;
  plan_hash: string;
  base_version: number;
  status: string;
  ddl_up: string | null;
  ddl_down: string | null;
  created_by: string;
  approval_expires_at: Date | null;
  applied_version: number | null;
  dry_run_ok: boolean;
}

async function load(c: PoolClient, id: string, lock = false): Promise<ChangesetRow> {
  const r = await c.query<ChangesetRow>(
    `select * from meta.changeset where id = $1${lock ? ' for update' : ''}`,
    [id],
  );
  const row = r.rows[0];
  if (!row) throw new ChangesetStateError(`changeset ${id} not found`);
  return row;
}

/** Runs up, down, up inside a transaction that is always rolled back (spec 5.6 step 6). */
export async function dryRunChangeset(
  owner: Pool,
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const c = await owner.connect();
  try {
    await c.query('begin');
    const row = await load(c, id);
    if (row.status !== 'validated' && row.status !== 'approved') {
      throw new ChangesetStateError(`cannot dry-run a ${row.status} changeset`);
    }
    const plan = changesetPlan.parse(row.plan);
    const state = await c.query<{ version: number }>('select version from meta.state where id = 1');
    const ddl = generateDdl(plan, (state.rows[0]?.version ?? 0) + 1);
    for (const stmts of [ddl.up, ddl.down, ddl.up]) {
      for (const s of stmts) await c.query(s);
    }
    await c.query('rollback');
    // Recorded outside the rolled-back transaction: approval requires a passing dry-run.
    await c.query('update meta.changeset set dry_run_ok = true where id = $1', [id]);
    return { ok: true };
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    return { ok: false, error: (err as Error).message };
  } finally {
    c.release();
  }
}

/** Approval is bound to the plan hash and base version, and expires (spec 5.6 step 7). */
export async function approveChangeset(
  owner: Pool,
  id: string,
  approverId: string,
  planHash: string,
  ttlMinutes = 60,
): Promise<void> {
  await tx(owner, async (c) => {
    await c.query("select set_config('app.principal_id', $1, true)", [
      normalizeUuid(approverId, 'actorId'),
    ]);
    const row = await load(c, id, true);
    if (row.status !== 'validated')
      throw new ChangesetStateError(`cannot approve a ${row.status} changeset`);
    if (row.plan_hash !== planHash)
      throw new ChangesetStateError('plan changed since it was reviewed');
    if (!row.dry_run_ok) throw new ChangesetStateError('run a passing dry-run before approval');
    const v = await c.query<{ version: number }>('select version from meta.state where id = 1');
    if (v.rows[0]?.version !== row.base_version) {
      throw new ChangesetStateError('metadata changed since this plan was made; propose it again');
    }
    await c.query(
      `update meta.changeset set status = 'approved', approved_by = $2,
         approval_expires_at = now() + make_interval(mins => $3) where id = $1`,
      [id, approverId, ttlMinutes],
    );
    await appendAudit(c, {
      principalType: 'user',
      principalId: approverId,
      command: 'studio.approveChangeset',
      entity: 'meta.changeset',
      recordId: id,
      payloadHash: planHash,
      after: { approvedBy: approverId, createdBy: row.created_by, ttlMinutes },
    });
  });
}

async function writeMetadata(c: PoolClient, plan: ChangesetPlan, version: number): Promise<void> {
  const entityId = async (key: string): Promise<string> => {
    const r = await c.query<{ id: string }>(
      'select id from meta.entity where key = $1 and archived_at is null',
      [key],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error(`entity ${key} not found`);
    return id;
  };
  const insertField = async (eid: string, f: FieldSpec, position: number): Promise<string> => {
    const ref = f.type === 'link' && f.options.entity ? await entityId(f.options.entity) : null;
    const r = await c.query<{ id: string }>(
      `insert into meta.field (entity_id, key, type, label_he, label_en, required, options, column_name,
         ref_entity_id, position, created_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [
        eid,
        f.key,
        f.type,
        f.label.he,
        f.label.en,
        f.required,
        JSON.stringify(f.options),
        f.type === 'formula' ? null : f.key,
        ref,
        position,
        version,
      ],
    );
    return r.rows[0]?.id ?? '';
  };
  for (const op of plan.operations) {
    switch (op.op) {
      case 'add_entity':
      case 'add_child_entity': {
        const e = await c.query<{ id: string }>(
          `insert into meta.entity (key, label_he, label_en, storage, table_name, created_version)
           values ($1,$2,$3,'ext',$4,$5) returning id`,
          [op.entity, op.label.he, op.label.en, `t_${op.entity}`, version],
        );
        const eid = e.rows[0]?.id ?? '';
        let pos = 0;
        if (op.op === 'add_child_entity') {
          const pid = await entityId(op.parent);
          const fk = await c.query<{ id: string }>(
            `insert into meta.field (entity_id, key, type, label_he, label_en, required, options, column_name,
               ref_entity_id, is_system, position, created_version)
             values ($1,$2,'link',$3,$4,true,$5,$2,$6,true,0,$7) returning id`,
            [
              eid,
              `${op.parent}_id`,
              'רשומת אב',
              'Parent record',
              JSON.stringify({ entity: op.parent }),
              pid,
              version,
            ],
          );
          await c.query(
            `insert into meta.relation (parent_entity_id, child_entity_id, fk_field_id, created_version)
             values ($1,$2,$3,$4)`,
            [pid, eid, fk.rows[0]?.id, version],
          );
          pos = 1;
        }
        for (const f of op.fields) await insertField(eid, f, pos++);
        break;
      }
      case 'add_field': {
        const eid = await entityId(op.entity);
        const n = await c.query<{ n: number }>(
          'select count(*)::int as n from meta.field where entity_id = $1',
          [eid],
        );
        await insertField(eid, op.field, n.rows[0]?.n ?? 0);
        break;
      }
      case 'add_form': {
        const eid = await entityId(op.entity);
        let parentFormId: string | null = null;
        let relationId: string | null = null;
        if (op.parentForm) {
          const pf = await c.query<{ id: string; entity_id: string }>(
            'select id, entity_id from meta.form where key = $1 and archived_at is null',
            [op.parentForm],
          );
          parentFormId = pf.rows[0]?.id ?? null;
          const rel = await c.query<{ id: string }>(
            'select id from meta.relation where parent_entity_id = $1 and child_entity_id = $2 and archived_at is null',
            [pf.rows[0]?.entity_id, eid],
          );
          relationId = rel.rows[0]?.id ?? null;
        }
        await c.query(
          `insert into meta.form (key, entity_id, label_he, label_en, parent_form_id, relation_id, created_version)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [op.form, eid, op.label.he, op.label.en, parentFormId, relationId, version],
        );
        break;
      }
      case 'rename_label': {
        const eid = await entityId(op.entity);
        if (op.field) {
          await c.query(
            'update meta.field set label_he = $3, label_en = $4 where entity_id = $1 and key = $2 and archived_at is null',
            [eid, op.field, op.label.he, op.label.en],
          );
        } else {
          await c.query('update meta.entity set label_he = $2, label_en = $3 where id = $1', [
            eid,
            op.label.he,
            op.label.en,
          ]);
        }
        break;
      }
    }
  }
}

/** Applies an approved changeset: DDL + metadata + version bump + audit, in one transaction. */
export async function applyChangeset(
  owner: Pool,
  id: string,
  actorId: string,
  planHash: string,
): Promise<number> {
  return tx(owner, async (c) => {
    await c.query("select set_config('app.principal_id', $1, true)", [
      normalizeUuid(actorId, 'actorId'),
    ]);
    const state = await c.query<{ version: number }>(
      'select version from meta.state where id = 1 for update',
    );
    const current = state.rows[0]?.version ?? 0;
    const row = await load(c, id, true);
    if (row.status !== 'approved')
      throw new ChangesetStateError(`cannot apply a ${row.status} changeset`);
    if (row.plan_hash !== planHash) throw new ChangesetStateError('plan changed since approval');
    const fresh = await c.query(
      'select 1 from meta.changeset where id = $1 and approval_expires_at > now()',
      [id],
    );
    if (!fresh.rowCount) {
      throw new ChangesetStateError('approval expired; approve again');
    }
    if (row.base_version !== current)
      throw new ChangesetStateError('metadata changed since approval; propose again');
    const version = current + 1;
    // Never execute stored SQL: re-validate and regenerate the DDL from the approved plan.
    const plan = changesetPlan.parse(row.plan);
    if (hashPlan(plan) !== row.plan_hash)
      throw new ChangesetStateError('stored plan does not match its hash');
    const issues = validatePlan(plan, await loadSnapshot(c));
    if (issues.length)
      throw new ChangesetStateError(`plan no longer valid: ${issues[0]?.message ?? ''}`);
    const ddl = generateDdl(plan, version);
    for (const s of ddl.up) await c.query(s);
    await writeMetadata(c, plan, version);
    await c.query('update meta.state set version = $1 where id = 1', [version]);
    await c.query(
      `update meta.changeset set status = 'applied', applied_version = $2, applied_at = now(),
         ddl_up = $3, ddl_down = $4 where id = $1`,
      [id, version, JSON.stringify(ddl.up), JSON.stringify(ddl.down)],
    );
    await appendAudit(c, {
      principalType: 'user',
      principalId: actorId,
      command: 'studio.applyChangeset',
      entity: 'meta.changeset',
      recordId: id,
      payloadHash: planHash,
      after: { version, title: row.plan.title },
    });
    return version;
  });
}

/** Rolls back the most recent applied changeset. Data is archived, never dropped. */
export async function rollbackChangeset(owner: Pool, id: string, actorId: string): Promise<number> {
  return tx(owner, async (c) => {
    await c.query("select set_config('app.principal_id', $1, true)", [
      normalizeUuid(actorId, 'actorId'),
    ]);
    const state = await c.query<{ version: number }>(
      'select version from meta.state where id = 1 for update',
    );
    const current = state.rows[0]?.version ?? 0;
    const row = await load(c, id, true);
    if (row.status !== 'applied')
      throw new ChangesetStateError(`cannot roll back a ${row.status} changeset`);
    const later = await c.query(
      "select 1 from meta.changeset where status = 'applied' and applied_version > $1 limit 1",
      [row.applied_version],
    );
    if (later.rowCount) {
      throw new ChangesetStateError(
        'only the latest applied changeset can be rolled back; roll back newer ones first',
      );
    }
    // Regenerate the down DDL from the plan rather than trusting stored SQL.
    for (const s of generateDdl(changesetPlan.parse(row.plan), row.applied_version as number)
      .down) {
      await c.query(s);
    }
    const v = row.applied_version;
    await c.query(
      `update meta.entity set archived_at = now(), table_name = table_name || '__archived_v' || $1::text
       where created_version = $1 and archived_at is null`,
      [v],
    );
    for (const t of ['field', 'relation', 'form']) {
      await c.query(
        `update meta.${t} set archived_at = now() where created_version = $1 and archived_at is null`,
        [v],
      );
    }
    const version = current + 1;
    await c.query('update meta.state set version = $1 where id = 1', [version]);
    await c.query(
      `update meta.changeset set status = 'rolled_back', rolled_back_at = now() where id = $1`,
      [id],
    );
    await appendAudit(c, {
      principalType: 'user',
      principalId: actorId,
      command: 'studio.rollbackChangeset',
      entity: 'meta.changeset',
      recordId: id,
      payloadHash: row.plan_hash,
      after: { version },
    });
    return version;
  });
}
