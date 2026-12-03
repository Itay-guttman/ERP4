import { z } from 'zod';
import { defineQuery, type Deps } from './api-surface.ts';

/**
 * Board reads: a record's activity log (the item panel's Activity tab) and a project's sub-items
 * with update counts. The activity log covers board records only (no sensitive fields there);
 * other records' history stays in the audit log, which only people with access to it read.
 */
const ACTIVITY_ENTITIES = ['proj.task', 'proj.subtask', 'proj.project'] as const;
const SECRET = /secret|password|token|key|id_number|iban|account_no/i;

export function registerActivity(deps: Deps): void {
  defineQuery(deps, {
    name: 'proj.activity',
    module: 'proj',
    summary:
      'A board item’s history (task, sub-item or project): who created or changed it, when, and which fields (newest first).',
    path: '/v1/activity',
    params: z.object({
      companyId: z.uuid(),
      entity: z.enum(ACTIVITY_ENTITIES),
      id: z.uuid(),
    }),
    run: async (c, p) => {
      const rows = (
        await c.query<{
          ts: Date;
          command: string;
          who: string | null;
          before: Record<string, unknown> | null;
          after: Record<string, unknown> | null;
        }>(
          `select l.ts, l.command,
                  coalesce(u.display_name, u.email::text, t.name) as who, l.before, l.after
             from audit.command_log l
             left join core.app_user u on u.id = coalesce(l.on_behalf_of, l.principal_id)
             left join core.api_token t on t.id = l.principal_id
            where l.company_id = $1 and l.entity = $2 and l.record_id = $3
            order by l.seq desc limit 200`,
          [p.companyId, p.entity, p.id],
        )
      ).rows;
      const skip = new Set(['id', 'companyId', 'company_id', 'operationKey']);
      return rows.map((r) => {
        const after = r.after ?? {};
        const before = r.before ?? {};
        const changes = Object.keys(after)
          .filter(
            (k) =>
              !skip.has(k) &&
              !SECRET.test(k) &&
              JSON.stringify(after[k]) !== JSON.stringify(before[k]),
          )
          .map((k) => ({ field: k, from: before[k] ?? null, to: after[k] ?? null }));
        return {
          at: r.ts.toISOString(),
          who: r.who,
          kind: r.command.endsWith('.create') ? 'created' : 'changed',
          changes,
        };
      });
    },
  });

  /** A project's sub-items and how many updates each task has (one read for the board). */
  defineQuery(deps, {
    name: 'proj.boardChildren',
    module: 'proj',
    summary: "A project's sub-items and the number of updates on each task (for the board view).",
    path: '/v1/proj/board-children',
    params: z.object({ companyId: z.uuid(), projectId: z.uuid() }),
    run: async (c, p) => {
      const subitems = (
        await c.query(
          `select s.id, s.task_id, s.title, s.assignee_id, s.status,
                  to_char(s.due_date, 'YYYY-MM-DD') as due_date, s.custom
             from proj.subtask s join proj.task t on t.id = s.task_id
            where s.company_id = $1 and t.project_id = $2 and s.archived_at is null and t.archived_at is null
            order by s.created_at, s.id`,
          [p.companyId, p.projectId],
        )
      ).rows;
      const counts = (
        await c.query<{ task_id: string; n: number }>(
          `select u.task_id, count(*)::int as n
             from proj.update u join proj.task t on t.id = u.task_id
            where u.company_id = $1 and t.project_id = $2
            group by u.task_id`,
          [p.companyId, p.projectId],
        )
      ).rows;
      return { subitems, updates: Object.fromEntries(counts.map((x) => [x.task_id, x.n])) };
    },
  });
}
