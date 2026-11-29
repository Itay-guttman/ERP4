import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { z } from 'zod';
import { appendAudit } from './audit.ts';
import { canonicalJson } from './canonical-json.ts';
import { withSession } from './session.ts';

export interface Principal {
  type: 'user' | 'agent' | 'service';
  id: string;
  onBehalfOf?: string;
  ai?: { provider: string; model: string; promptRef?: string };
}

export interface CommandContext {
  principal: Principal;
  companyIds: readonly string[];
  correlationId: string;
}

export interface CommandEffects {
  /** Emit a domain event through the transactional outbox. */
  emit: (type: string, payload: unknown, companyId?: string) => Promise<void>;
}

export interface CommandOutcome<R> {
  result: R;
  audit?: {
    companyId?: string;
    entity?: string;
    recordId?: string;
    before?: unknown;
    after?: unknown;
  };
}

export interface CommandDef<S extends z.ZodType, R> {
  name: string;
  input: S;
  /** Return false (or throw) to deny. Runs inside the transaction, before the handler. */
  authorize: (ctx: CommandContext, input: z.infer<S>, client: PoolClient) => Promise<boolean>;
  handle: (
    client: PoolClient,
    input: z.infer<S>,
    ctx: CommandContext,
    fx: CommandEffects,
  ) => Promise<CommandOutcome<R>>;
}

export class CommandValidationError extends Error {
  readonly issues: z.core.$ZodIssue[];
  constructor(issues: z.core.$ZodIssue[]) {
    super('Command input is invalid');
    this.issues = issues;
  }
}
export class CommandDeniedError extends Error {}
export class IdempotencyConflictError extends Error {}
export class UnknownCommandError extends Error {}

export interface ExecuteResult<R> {
  result: R;
  auditId: string | null;
  replayed: boolean;
}

/**
 * Every write in ERP4 goes through here (docs/invariants.md invariant 6): validate, authorize,
 * run idempotently, audit and emit events, all in one transaction under RLS.
 */
export class CommandBus {
  private readonly commands = new Map<string, CommandDef<z.ZodType, unknown>>();
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  register<S extends z.ZodType, R>(def: CommandDef<S, R>): void {
    if (this.commands.has(def.name)) throw new Error(`Command already registered: ${def.name}`);
    this.commands.set(def.name, def as unknown as CommandDef<z.ZodType, unknown>);
  }

  async execute<R>(
    name: string,
    rawInput: unknown,
    ctx: Omit<CommandContext, 'correlationId'> & { correlationId?: string },
    idempotencyKey: string,
  ): Promise<ExecuteResult<R>> {
    const def = this.commands.get(name);
    if (!def) throw new UnknownCommandError(name);
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw new Error('Idempotency-Key is required (max 200 chars)');
    }
    const parsed = def.input.safeParse(rawInput);
    if (!parsed.success) throw new CommandValidationError(parsed.error.issues);
    const input = parsed.data;
    const fullCtx: CommandContext = { ...ctx, correlationId: ctx.correlationId ?? randomUUID() };
    // The hash covers who acts for whom and for which companies, so a key cannot be
    // replayed under another delegation or after the company scope changed.
    const requestHash = createHash('sha256')
      .update(
        canonicalJson({
          name,
          input,
          onBehalfOf: ctx.principal.onBehalfOf?.toLowerCase() ?? null,
          companyIds: [...ctx.companyIds].map((c) => c.toLowerCase()).sort(),
        }),
      )
      .digest('hex');

    return withSession(
      this.pool,
      { principalId: ctx.principal.id, companyIds: ctx.companyIds },
      async (client) => {
        // Claim the key. A concurrent claim of the same key blocks here until the other
        // transaction ends, then sees its row.
        const claimed = await client.query(
          `insert into core.idempotency_key (principal_id, key, command, request_hash)
           values ($1, $2, $3, $4) on conflict do nothing`,
          [ctx.principal.id, idempotencyKey, name, requestHash],
        );
        if (claimed.rowCount === 0) {
          const prior = await client.query<{ request_hash: string; response: ExecuteResult<R> }>(
            'select request_hash, response from core.idempotency_key where principal_id = $1 and key = $2',
            [ctx.principal.id, idempotencyKey],
          );
          const row = prior.rows[0];
          if (!row || row.request_hash !== requestHash) {
            throw new IdempotencyConflictError(
              `Idempotency-Key ${idempotencyKey} was used with a different request`,
            );
          }
          return { ...row.response, replayed: true };
        }

        if (!(await def.authorize(fullCtx, input, client))) {
          throw new CommandDeniedError(`Not allowed: ${name}`);
        }

        const fx: CommandEffects = {
          emit: async (type, payload, companyId) => {
            await client.query(
              'insert into outbox.event (company_id, type, payload, correlation_id) values ($1, $2, $3, $4)',
              [companyId ?? null, type, JSON.stringify(payload), fullCtx.correlationId],
            );
          },
        };
        const outcome = await def.handle(client, input, fullCtx, fx);
        const auditId = await appendAudit(client, {
          principalType: ctx.principal.type,
          principalId: ctx.principal.id,
          onBehalfOf: ctx.principal.onBehalfOf,
          companyId: outcome.audit?.companyId,
          command: name,
          entity: outcome.audit?.entity,
          recordId: outcome.audit?.recordId,
          payloadHash: requestHash,
          before: outcome.audit?.before,
          after: outcome.audit?.after,
          correlationId: fullCtx.correlationId,
          aiProvider: ctx.principal.ai?.provider,
          aiModel: ctx.principal.ai?.model,
          promptRef: ctx.principal.ai?.promptRef,
        });
        const response: ExecuteResult<R> = {
          // Results must be plain JSON; undefined is stored as null so replays match.
          result: (outcome.result ?? null) as R,
          auditId,
          replayed: false,
        };
        await client.query(
          'update core.idempotency_key set response = $3 where principal_id = $1 and key = $2',
          [ctx.principal.id, idempotencyKey, JSON.stringify(response)],
        );
        return response;
      },
    );
  }
}
