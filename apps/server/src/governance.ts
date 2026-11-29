import { z } from 'zod';
import { withSession } from '@erp4/kernel';
import { canRun, inCompany, runCommand, type Actor, type Deps } from './api-surface.ts';

/**
 * Agent governance (Phase 6, gate G6). Agents reach writes only through REST and MCP, and both go
 * through `runAgentCommand`:
 * - a token in 'approval' mode does not write: the command becomes an approval task that a person
 *   (the token's owner or a company owner) approves, rejects, or lets wait;
 * - every write an agent makes is logged with how to undo it, where an undo exists, and a person
 *   can undo it from the AI workers screen.
 */

/** How to reverse a command, from its input and result. Only safe, complete reversals belong here. */
const UNDO: Record<
  string,
  (
    input: Record<string, unknown>,
    result: Record<string, unknown>,
  ) => Record<string, unknown> | null
> = {
  'sales.createSO': (i, r) =>
    typeof r['id'] === 'string'
      ? {
          command: 'sales.cancelSO',
          input: { companyId: i['companyId'], soId: r['id'], reason: 'undo of an agent action' },
        }
      : null,
};

const resultOf = (r: unknown): Record<string, unknown> => {
  const x = (r as { result?: unknown })?.result;
  return x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
};

/** Runs a command for REST/MCP callers, with the agent rules applied. People pass straight through. */
export async function runAgentCommand(
  deps: Pick<Deps, 'bus' | 'catalog' | 'runtime'>,
  actor: Actor,
  name: string,
  body: Record<string, unknown>,
  key: string,
): Promise<{ replayed: boolean; result?: unknown }> {
  const agent = actor.agent;
  if (!agent) return runCommand(deps, actor, name, body, key);
  const companyId = String(body['companyId'] ?? '');
  if (agent.writeMode === 'approval') {
    // canRun still applies: an approval token cannot even request what it may not run.
    if (!z.uuid().safeParse(companyId).success || !inCompany(actor.companyIds, companyId))
      throw Object.assign(
        new Error('companyId is required and must be one of the token’s companies'),
        {
          statusCode: 403,
        },
      );
    if (!deps.catalog.commands.has(name))
      throw Object.assign(new Error(`unknown command ${name}`), { statusCode: 404 });
    if (!canRun(actor, name))
      throw Object.assign(new Error(`this token may not run ${name}`), { statusCode: 403 });
    const t = await withSession(
      deps.runtime,
      { principalId: actor.userId, companyIds: [companyId] },
      (c) =>
        c.query<{ id: string; status: string; inserted: boolean }>(
          `insert into core.approval_task (company_id, token_id, token_name, requested_for, command, input, idem_key, grant_id)
           values ($1,$2,$3,$4,$5,$6,$7,$8)
           on conflict ((coalesce(grant_id, token_id)), idem_key) do update set idem_key = excluded.idem_key
           returning id, status, (xmax = 0) as inserted, command = $5 and input = $6::jsonb as same`,
          [
            companyId,
            agent.tokenId,
            agent.name,
            actor.userId,
            name,
            body,
            key,
            agent.grantId ?? null,
          ],
        ),
    );
    const row = t.rows[0] as { id: string; status: string; inserted: boolean; same: boolean };
    if (!row.same)
      throw Object.assign(new Error('this idempotency key was used for a different request'), {
        statusCode: 409,
      });
    return {
      replayed: !row.inserted,
      result: {
        approvalTask: row.id,
        status: row.status,
        message: 'this agent needs approval: a person will approve or reject the action',
      },
    };
  }
  const r = await runCommand(deps, actor, name, body, key);
  if (!r.replayed && z.uuid().safeParse(companyId).success)
    await logAction(deps, actor.userId, companyId, agent.tokenId, agent.name, name, body, r, null);
  return r;
}

async function logAction(
  deps: Pick<Deps, 'runtime'>,
  principalId: string,
  companyId: string,
  tokenId: string,
  tokenName: string,
  command: string,
  input: Record<string, unknown>,
  r: unknown,
  taskId: string | null,
): Promise<void> {
  const res = resultOf(r);
  const undo = UNDO[command]?.(input, res) ?? null;
  await withSession(deps.runtime, { principalId, companyIds: [companyId] }, (c) =>
    c.query(
      `insert into core.agent_action (company_id, token_id, token_name, command, record_id, undo_command, undo_input, approval_task_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        companyId,
        tokenId,
        tokenName,
        command,
        typeof res['id'] === 'string' ? res['id'] : null,
        undo ? undo['command'] : null,
        undo ? undo['input'] : null,
        taskId,
      ],
    ),
  );
}

export function registerGovernance(deps: Deps): void {
  const { app, runtime, actorOf } = deps;

  const person = async (
    req: Parameters<Deps['actorOf']>[0],
    reply: Parameters<Deps['actorOf']>[1],
  ): Promise<Actor | null> => {
    const a = await actorOf(req, reply);
    if (!a) return null;
    if (a.agent) {
      void reply
        .code(403)
        .send({ error: 'forbidden', message: 'a person decides on agent actions' });
      return null;
    }
    return a;
  };
  const sess = (a: Actor) => ({ principalId: a.userId, companyIds: a.companyIds });
  const isOwner = async (a: Actor, companyId: string) =>
    withSession(runtime, sess(a), async (c) => {
      const r = await c.query(
        `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
          where ur.user_id = $1 and r.key = 'owner' and ur.company_id = $2 limit 1`,
        [a.userId, companyId],
      );
      return (r.rowCount ?? 0) > 0;
    });

  app.get<{ Querystring: { companyId?: string; status?: string } }>(
    '/v1/approvals',
    async (req, reply) => {
      const a = await person(req, reply);
      if (!a) return reply;
      const companyId = String(req.query.companyId ?? '');
      if (!inCompany(a.companyIds, companyId)) return reply.code(403).send({ error: 'forbidden' });
      return withSession(
        runtime,
        sess(a),
        async (c) =>
          (
            await c.query(
              `select id, token_name, requested_for, command, input, status, result, error, decided_by, decided_at, created_at
               from core.approval_task where company_id = $1 and ($2::text is null or status = $2)
              order by created_at desc limit 200`,
              [companyId, req.query.status ?? null],
            )
          ).rows,
      );
    },
  );

  const decide =
    (approve: boolean) =>
    async (
      req: Parameters<Deps['actorOf']>[0] & { params: { id: string } },
      reply: Parameters<Deps['actorOf']>[1],
    ) => {
      const a = await person(req, reply);
      if (!a) return reply;
      const id = z.uuid().parse(req.params.id);
      const task = await withSession(
        runtime,
        sess(a),
        async (c) =>
          (
            await c.query<{
              company_id: string;
              token_id: string;
              token_name: string;
              requested_for: string;
              command: string;
              input: Record<string, unknown>;
              status: string;
            }>('select * from core.approval_task where id = $1', [id])
          ).rows[0],
      );
      if (!task) return reply.code(404).send({ error: 'not_found' });
      if (task.status !== 'pending')
        return reply.code(409).send({ error: 'decided', message: `already ${task.status}` });
      if (a.userId !== task.requested_for && !(await isOwner(a, task.company_id)))
        return reply
          .code(403)
          .send({ error: 'forbidden', message: 'the token’s owner or a company owner decides' });
      // Claim the task first, so two people cannot both run it.
      const claimed = await withSession(runtime, sess(a), (c) =>
        c.query(
          `update core.approval_task set status = $2, decided_by = $3, decided_at = now()
            where id = $1 and status = 'pending'`,
          [id, approve ? 'approved' : 'rejected', a.userId],
        ),
      );
      if (!claimed.rowCount) return reply.code(409).send({ error: 'decided' });
      if (!approve) return { status: 'rejected' };
      // A revoked token's requests are not carried out.
      const live = await withSession(
        runtime,
        sess(a),
        async (c) =>
          (
            await c.query<{ revoked: boolean }>(
              'select revoked_at is not null as revoked from core.api_token where id = $1',
              [task.token_id],
            )
          ).rows[0],
      );
      if (live?.revoked) {
        await withSession(runtime, sess(a), (c) =>
          c.query(
            "update core.approval_task set status = 'rejected', error = 'token revoked' where id = $1",
            [id],
          ),
        );
        return reply.code(409).send({ error: 'revoked', message: 'the agent’s token was revoked' });
      }
      let r: Awaited<ReturnType<typeof runCommand>>;
      try {
        // Runs as the approving person: their rights apply, and the audit names them.
        r = await runCommand(
          deps,
          { userId: a.userId, companyIds: a.companyIds },
          task.command,
          task.input,
          `approval:${id}`,
        );
      } catch (err) {
        await withSession(runtime, sess(a), (c) =>
          c.query("update core.approval_task set status = 'failed', error = $2 where id = $1", [
            id,
            String((err as Error).message).slice(0, 500),
          ]),
        );
        throw err;
      }
      // The command ran: recording it never turns the task into "failed".
      await withSession(runtime, sess(a), (c) =>
        c.query('update core.approval_task set result = $2 where id = $1', [
          id,
          JSON.stringify(resultOf(r)),
        ]),
      ).catch(() => undefined);
      await logAction(
        deps,
        a.userId,
        task.company_id,
        task.token_id,
        task.token_name,
        task.command,
        task.input,
        r,
        id,
      ).catch(() => undefined);
      return { status: 'approved', result: resultOf(r) };
    };
  app.post<{ Params: { id: string } }>('/v1/approvals/:id/approve', (req, reply) =>
    decide(true)(req, reply),
  );
  app.post<{ Params: { id: string } }>('/v1/approvals/:id/reject', (req, reply) =>
    decide(false)(req, reply),
  );

  app.get<{ Querystring: { companyId?: string } }>('/v1/agents/actions', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const companyId = String(req.query.companyId ?? '');
    if (!inCompany(a.companyIds, companyId)) return reply.code(403).send({ error: 'forbidden' });
    return withSession(
      runtime,
      sess(a),
      async (c) =>
        (
          await c.query(
            `select id, token_name, command, record_id, undo_command is not null as can_undo, undone_at, approval_task_id, created_at
             from core.agent_action where company_id = $1 order by created_at desc limit 200`,
            [companyId],
          )
        ).rows,
    );
  });

  app.post<{ Params: { id: string } }>('/v1/agents/actions/:id/undo', async (req, reply) => {
    const a = await person(req, reply);
    if (!a) return reply;
    const id = z.uuid().parse(req.params.id);
    // Same rule as approving: the token's owner or a company owner undoes an agent's action.
    const who = await withSession(
      runtime,
      sess(a),
      async (c) =>
        (
          await c.query<{ company_id: string; owner: string | null }>(
            `select x.company_id, t.user_id as owner from core.agent_action x
             left join core.api_token t on t.id = x.token_id where x.id = $1`,
            [id],
          )
        ).rows[0],
    );
    if (!who) return reply.code(404).send({ error: 'not_found' });
    if (who.owner !== a.userId && !(await isOwner(a, who.company_id)))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'the token’s owner or a company owner undoes it' });
    const act = await withSession(
      runtime,
      sess(a),
      async (c) =>
        (
          await c.query<{
            company_id: string;
            undo_command: string | null;
            undo_input: Record<string, unknown> | null;
            undone_at: Date | null;
          }>(
            'update core.agent_action set undone_at = now(), undone_by = $2 where id = $1 and undone_at is null and undo_command is not null returning company_id, undo_command, undo_input, undone_at',
            [id, a.userId],
          )
        ).rows[0],
    );
    if (!act?.undo_command || !act.undo_input)
      return reply
        .code(409)
        .send({ error: 'cannot_undo', message: 'nothing to undo, or already undone' });
    try {
      const r = await runCommand(
        deps,
        { userId: a.userId, companyIds: a.companyIds },
        act.undo_command,
        act.undo_input,
        `undo:${id}`,
      );
      return { status: 'undone', result: resultOf(r) };
    } catch (err) {
      await withSession(runtime, sess(a), (c) =>
        c.query('update core.agent_action set undone_at = null, undone_by = null where id = $1', [
          id,
        ]),
      );
      throw err;
    }
  });
}
