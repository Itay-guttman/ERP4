import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { appendAudit, canonicalJson, withSession } from '@erp4/kernel';
import type { Actor, Deps } from './api-surface.ts';

/**
 * API tokens for agents, scripts and MCP clients (spec 7: headless from day one).
 * - A token acts for the user who created it, within a subset of that user's companies.
 * - Read-only unless created with write scope; write scope can be limited to named commands.
 * - Only a SHA-256 hash is stored; the token is shown once.
 * - Tokens are created and revoked by people only: these routes refuse token callers, and they
 *   are deliberately not in the catalog, so no agent can mint or widen its own access.
 */

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function resolveToken(runtime: Pool, token: string): Promise<Actor | null> {
  if (!/^erp4_[A-Za-z0-9_-]{30,80}$/.test(token)) return null;
  const c = await runtime.connect();
  try {
    await c.query('begin');
    await c.query('set local role erp4_app');
    const r = await c.query<{
      id: string;
      user_id: string;
      name: string;
      company_ids: string[];
      can_write: boolean;
      commands: string[] | null;
      write_mode: 'direct' | 'approval';
      audience: 'api' | 'mcp';
      grant_id: string | null;
    }>('select * from core.resolve_api_token($1)', [hashToken(token)]);
    await c.query('commit');
    const t = r.rows[0];
    if (!t) return null;
    return {
      userId: t.user_id,
      companyIds: t.company_ids,
      agent: {
        tokenId: t.id,
        name: t.name,
        write: t.can_write,
        commands: t.commands,
        writeMode: t.write_mode,
        audience: t.audience,
        grantId: t.grant_id,
      },
    };
  } catch {
    await c.query('rollback').catch(() => undefined);
    return null;
  } finally {
    c.release();
  }
}

const createInput = z.object({
  name: z.string().min(1).max(100),
  companyIds: z.array(z.uuid()).min(1).max(50),
  write: z.boolean().default(false),
  commands: z.array(z.string().min(1).max(100)).max(200).optional(),
  expiresAt: z.iso.datetime().optional(),
  instructions: z.string().max(20000).optional(),
  /** 'approval': the agent may only request writes; a person approves each one. */
  writeMode: z.enum(['direct', 'approval']).default('direct'),
});

export function registerAgentAccess(deps: Deps): void {
  const { app, runtime, actorOf, catalog } = deps;

  const person = async (
    req: Parameters<Deps['actorOf']>[0],
    reply: Parameters<Deps['actorOf']>[1],
  ) => {
    const actor = await actorOf(req, reply);
    if (!actor) return null;
    if (actor.agent) {
      void reply.code(403).send({ error: 'forbidden', message: 'tokens are managed by people' });
      return null;
    }
    return actor;
  };

  /** Who the caller is and what it may do: the first call an agent should make. */
  app.get('/v1/me', async (req, reply) => {
    const actor = await actorOf(req, reply);
    if (!actor) return reply;
    return {
      userId: actor.userId,
      companyIds: actor.companyIds,
      kind: actor.agent ? 'agent' : 'user',
      ...(actor.agent
        ? {
            token: {
              id: actor.agent.tokenId,
              name: actor.agent.name,
              write: actor.agent.write,
              commands: actor.agent.commands,
            },
          }
        : {}),
    };
  });

  app.post<{ Body: unknown }>('/v1/agents/tokens', async (req, reply) => {
    const actor = await person(req, reply);
    if (!actor) return reply;
    const x = createInput.parse(req.body);
    const lower = actor.companyIds.map((c) => c.toLowerCase());
    if (x.companyIds.some((c) => !lower.includes(c.toLowerCase())))
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'a token cannot reach companies you cannot' });
    const unknown = (x.commands ?? []).filter(
      (n) => !catalog.commands.has(n) && n !== 'data.create' && n !== 'data.update',
    );
    if (unknown.length)
      return reply
        .code(400)
        .send({ error: 'bad_request', message: `unknown commands: ${unknown.join(', ')}` });
    const token = `erp4_${randomBytes(32).toString('base64url')}`;
    const row = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      async (c) => {
        const r = await c.query<{ id: string; created_at: string }>(
          `insert into core.api_token (user_id, name, company_ids, token_hash, token_prefix, can_write, commands, expires_at, instructions, write_mode)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, created_at`,
          [
            actor.userId,
            x.name,
            x.companyIds,
            hashToken(token),
            token.slice(0, 12),
            x.write,
            x.commands ?? null,
            x.expiresAt ?? null,
            x.instructions ?? null,
            x.writeMode,
          ],
        );
        const id = r.rows[0]?.id as string;
        const after = {
          name: x.name,
          companyIds: x.companyIds,
          write: x.write,
          commands: x.commands ?? null,
        };
        await appendAudit(c, {
          principalType: 'user',
          principalId: actor.userId,
          companyId: x.companyIds[0],
          command: 'core.createApiToken',
          entity: 'core.api_token',
          recordId: id,
          payloadHash: createHash('sha256').update(canonicalJson(after)).digest('hex'),
          after,
          correlationId: randomUUID(),
        });
        return { id, createdAt: r.rows[0]?.created_at };
      },
    );
    return reply.code(201).send({ ...row, token, note: 'Shown once. Store it securely.' });
  });

  app.get('/v1/agents/tokens', async (req, reply) => {
    const actor = await person(req, reply);
    if (!actor) return reply;
    return withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      async (c) =>
        (
          await c.query(
            `select id, name, token_prefix, company_ids, can_write, commands, instructions, created_at, expires_at, revoked_at, last_used_at
             from core.api_token where grant_id is null order by created_at desc`,
          )
        ).rows,
    );
  });

  app.post<{ Params: { id: string } }>('/v1/agents/tokens/:id/revoke', async (req, reply) => {
    const actor = await person(req, reply);
    if (!actor) return reply;
    const id = z.uuid().parse(req.params.id);
    const done = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: actor.companyIds },
      async (c) => {
        const r = await c.query<{ company_ids: string[] }>(
          'update core.api_token set revoked_at = now() where id = $1 and revoked_at is null returning company_ids',
          [id],
        );
        if (!r.rows[0]) return false;
        const after = { revoked: true };
        await appendAudit(c, {
          principalType: 'user',
          principalId: actor.userId,
          companyId: r.rows[0].company_ids[0],
          command: 'core.revokeApiToken',
          entity: 'core.api_token',
          recordId: id,
          payloadHash: createHash('sha256').update(canonicalJson(after)).digest('hex'),
          after,
          correlationId: randomUUID(),
        });
        return true;
      },
    );
    return done ? { id, revoked: true } : reply.code(404).send({ error: 'not_found' });
  });
}
