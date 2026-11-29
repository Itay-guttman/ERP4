import type { PoolClient } from 'pg';
import { z } from 'zod';

/**
 * One catalog of everything the system can do (spec 7: headless first). Modules register each
 * command and query once; the REST API, OpenAPI, the MCP server and /v1/catalog are generated
 * from it, so every module is reachable by agents the day it exists.
 */

export interface CommandEntry {
  name: string;
  module: string;
  summary: string;
  input: z.ZodType;
  /** The Idempotency-Key becomes the document's operation key. */
  operationKey: boolean;
  /**
   * Runs outside a single bus transaction (for commands that run other commands, such as
   * automations). Without it the command runs on the bus.
   */
  execute?: (
    actor: unknown,
    body: Record<string, unknown>,
    key: string,
  ) => Promise<{ replayed: boolean; result?: unknown }>;
}

export interface QueryEntry {
  name: string;
  module: string;
  summary: string;
  /** REST path (GET); parameters come from the query string. */
  path: string;
  params: z.ZodObject;
  run: (c: PoolClient, params: Record<string, unknown> & { companyId: string }) => Promise<unknown>;
}

export class Catalog {
  readonly commands = new Map<string, CommandEntry>();
  readonly queries = new Map<string, QueryEntry>();

  addCommand(e: CommandEntry): void {
    if (this.commands.has(e.name)) throw new Error(`command ${e.name} registered twice`);
    this.commands.set(e.name, e);
  }

  addQuery(e: QueryEntry): void {
    if (this.queries.has(e.name)) throw new Error(`query ${e.name} registered twice`);
    this.queries.set(e.name, e);
  }

  /** Machine-readable description for agents and the OpenAPI document. */
  describe() {
    const schema = (s: z.ZodType) => {
      try {
        return z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });
      } catch {
        return {};
      }
    };
    return {
      commands: [...this.commands.values()].map((c) => ({
        name: c.name,
        module: c.module,
        summary: c.summary,
        operationKey: c.operationKey,
        input: schema(c.operationKey ? omitKey(c.input) : c.input),
      })),
      queries: [...this.queries.values()].map((q) => ({
        name: q.name,
        module: q.module,
        summary: q.summary,
        path: q.path,
        params: schema(q.params),
      })),
    };
  }
}

/** The operation key is taken from the Idempotency-Key header, so callers do not send it. */
export function omitKey(s: z.ZodType): z.ZodType {
  return s instanceof z.ZodObject && 'operationKey' in s.shape ? s.omit({ operationKey: true }) : s;
}

/** Standard query parameters: the company, plus optional dates and an account. */
export const companyParams = z.object({ companyId: z.uuid() });
