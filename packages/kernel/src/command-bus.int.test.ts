import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { createTestDb, type TestDb } from '../../testing/src/index.ts';
import { appendAudit, verifyAuditChain } from './audit.ts';
import { withSession } from './session.ts';
import {
  CommandBus,
  CommandDeniedError,
  CommandValidationError,
  IdempotencyConflictError,
} from './command-bus.ts';

let db: TestDb;
let bus: CommandBus;
let companyA: string;
const user = { type: 'user' as const, id: '00000000-0000-4000-8000-0000000000aa' };

beforeAll(async () => {
  db = await createTestDb();
  companyA = (
    await db.adminPool.query<{ id: string }>(
      `insert into core.company (code, name_he, name_en, country, functional_currency)
       values ('A', 'חברה א', 'Company A', 'IL', 'ILS') returning id`,
    )
  ).rows[0]!.id;
  // A throwaway table that stands in for a module's table.
  await db.adminPool.query(`
    create table core.test_note (
      id uuid primary key default gen_random_uuid(),
      company_id uuid not null references core.company (id),
      body text not null
    );
    alter table core.test_note enable row level security;
    create policy note_iso on core.test_note using (company_id = any (core.current_company_ids()))
      with check (company_id = any (core.current_company_ids()));
    grant select, insert on core.test_note to erp4_app;
  `);
  bus = new CommandBus(db.pool);
  bus.register({
    name: 'test.addNote',
    input: z.object({ companyId: z.uuid(), body: z.string().min(1) }),
    authorize: async (ctx, input) => ctx.companyIds.includes(input.companyId),
    handle: async (client, input, _ctx, fx) => {
      const r = await client.query<{ id: string }>(
        'insert into core.test_note (company_id, body) values ($1, $2) returning id',
        [input.companyId, input.body],
      );
      const id = r.rows[0]!.id;
      await fx.emit('note.added', { id }, input.companyId);
      return {
        result: { id },
        audit: {
          companyId: input.companyId,
          entity: 'test_note',
          recordId: id,
          after: { body: input.body },
        },
      };
    },
  });
});

afterAll(async () => {
  await db.drop();
});

const notes = async (): Promise<number> =>
  (await db.adminPool.query<{ n: number }>('select count(*)::int as n from core.test_note'))
    .rows[0]!.n;

describe('command bus', () => {
  it('replays the same key and payload without running the handler twice', async () => {
    const before = await notes();
    const ctx = { principal: user, companyIds: [companyA] };
    const first = await bus.execute(
      'test.addNote',
      { companyId: companyA, body: 'hi' },
      ctx,
      'k-1',
    );
    const again = await bus.execute(
      'test.addNote',
      { companyId: companyA, body: 'hi' },
      ctx,
      'k-1',
    );
    expect(first.replayed).toBe(false);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await notes()).toBe(before + 1);
  });

  it('rejects the same key with a different payload', async () => {
    const ctx = { principal: user, companyIds: [companyA] };
    await bus.execute('test.addNote', { companyId: companyA, body: 'one' }, ctx, 'k-2');
    await expect(
      bus.execute('test.addNote', { companyId: companyA, body: 'two' }, ctx, 'k-2'),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('runs once when two clients send the same key at the same time', async () => {
    const before = await notes();
    const ctx = { principal: user, companyIds: [companyA] };
    const input = { companyId: companyA, body: 'race' };
    const [x, y] = await Promise.all([
      bus.execute<{ id: string }>('test.addNote', input, ctx, 'k-race'),
      bus.execute<{ id: string }>('test.addNote', input, ctx, 'k-race'),
    ]);
    expect(x.result.id).toBe(y.result.id);
    expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
    expect(await notes()).toBe(before + 1);
  });

  it('rejects replaying a key under a different delegation', async () => {
    const ctx = { principal: user, companyIds: [companyA] };
    await bus.execute('test.addNote', { companyId: companyA, body: 'own' }, ctx, 'k-deleg');
    const agent = {
      type: 'agent' as const,
      id: user.id,
      onBehalfOf: '00000000-0000-4000-8000-0000000000cc',
    };
    await expect(
      bus.execute(
        'test.addNote',
        { companyId: companyA, body: 'own' },
        { principal: agent, companyIds: [companyA] },
        'k-deleg',
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('validates input with Zod before touching the database', async () => {
    await expect(
      bus.execute(
        'test.addNote',
        { companyId: 'nope', body: '' },
        { principal: user, companyIds: [companyA] },
        'k-3',
      ),
    ).rejects.toBeInstanceOf(CommandValidationError);
  });

  it('denies unauthorized commands and leaves no trace, so the key stays usable', async () => {
    const other = '00000000-0000-4000-8000-0000000000ff';
    const before = await notes();
    await expect(
      bus.execute(
        'test.addNote',
        { companyId: other, body: 'x' },
        { principal: user, companyIds: [companyA] },
        'k-4',
      ),
    ).rejects.toBeInstanceOf(CommandDeniedError);
    expect(await notes()).toBe(before);
    const r = await bus.execute(
      'test.addNote',
      { companyId: companyA, body: 'ok' },
      { principal: user, companyIds: [companyA] },
      'k-4',
    );
    expect(r.replayed).toBe(false);
  });

  it('audits principal, on-behalf-of, AI model and after-values, and emits an outbox event', async () => {
    const agent = {
      type: 'agent' as const,
      id: '00000000-0000-4000-8000-0000000000bb',
      onBehalfOf: user.id,
      ai: { provider: 'anthropic', model: 'test-model', promptRef: 'sha256:abc' },
    };
    const r = await bus.execute<{ id: string }>(
      'test.addNote',
      { companyId: companyA, body: 'by agent' },
      { principal: agent, companyIds: [companyA] },
      'k-5',
    );
    const a = await db.adminPool.query('select * from audit.command_log where id = $1', [
      r.auditId,
    ]);
    expect(a.rows[0]).toMatchObject({
      principal_type: 'agent',
      principal_id: agent.id,
      on_behalf_of: user.id,
      ai_provider: 'anthropic',
      ai_model: 'test-model',
      record_id: r.result.id,
      after: { body: 'by agent' },
    });
    const e = await db.adminPool.query(
      "select payload from outbox.event where type = 'note.added' and payload->>'id' = $1",
      [r.result.id],
    );
    expect(e.rowCount).toBe(1);
  });
});

describe('audit log', () => {
  it("a company session cannot read another company's audit rows", async () => {
    const companyB = (
      await db.adminPool.query<{ id: string }>(
        `insert into core.company (code, name_he, name_en, country, functional_currency)
         values ('B', 'חברה ב', 'Company B', 'US', 'USD') returning id`,
      )
    ).rows[0]!.id;
    await withSession(db.pool, { principalId: user.id, companyIds: [companyB] }, (c) =>
      appendAudit(c, {
        principalType: 'user',
        principalId: user.id,
        companyId: companyB,
        command: 'test.secret',
        payloadHash: 'x',
        after: { secret: 'B-data' },
      }),
    );
    const seen = await withSession(db.pool, { principalId: user.id, companyIds: [companyA] }, (c) =>
      c.query("select 1 from audit.command_log where command = 'test.secret'"),
    );
    expect(seen.rowCount).toBe(0);
  });

  it('verifies correctly while appends run concurrently', async () => {
    const appends = Array.from({ length: 8 }, (_, i) =>
      bus.execute(
        'test.addNote',
        { companyId: companyA, body: `c${i}` },
        { principal: user, companyIds: [companyA] },
        `k-conc-${i}`,
      ),
    );
    const checks = Array.from({ length: 4 }, () => verifyAuditChain(db.adminPool));
    const results = await Promise.all([...appends, ...checks]);
    expect(results.slice(8)).toEqual([null, null, null, null]);
  });

  it('keeps the chain valid for uppercase uuids and Decimal values', async () => {
    const upper = user.id.toUpperCase();
    await withSession(db.pool, { principalId: upper, companyIds: [companyA.toUpperCase()] }, (c) =>
      appendAudit(c, {
        principalType: 'user',
        principalId: upper,
        companyId: companyA.toUpperCase(),
        command: 'test.decimal',
        payloadHash: 'y',
        after: { amount: new Decimal('12.50'), when: new Date('2026-11-28T10:00:00Z') },
      }),
    );
    expect(await verifyAuditChain(db.adminPool)).toBeNull();
  });

  it('blocks UPDATE and DELETE even for the owner', async () => {
    await expect(db.adminPool.query("update audit.command_log set command = 'x'")).rejects.toThrow(
      /append-only/,
    );
    await expect(db.adminPool.query('delete from audit.command_log')).rejects.toThrow(
      /append-only/,
    );
  });

  it('verifies an intact chain and detects a tampered row', async () => {
    expect(await verifyAuditChain(db.adminPool)).toBeNull();
    const target = (
      await db.adminPool.query<{ seq: string }>(
        'select seq from audit.command_log order by seq limit 1 offset 1',
      )
    ).rows[0]!.seq;
    // A superuser-level attacker disables the trigger and edits history.
    await db.adminPool.query(
      'alter table audit.command_log disable trigger command_log_append_only',
    );
    await db.adminPool.query(
      'update audit.command_log set after = \'{"body":"forged"}\' where seq = $1',
      [target],
    );
    await db.adminPool.query(
      'alter table audit.command_log enable trigger command_log_append_only',
    );
    expect(await verifyAuditChain(db.adminPool)).toBe(target);
  });
});
