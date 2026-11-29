import { withSession } from '@erp4/kernel';
import { inCompany, type Deps } from './api-surface.ts';

/**
 * A person's notifications: system notices written to core.notification (a set-password link
 * made for them, an Engini automation's webhook that stopped after repeated failures, contract
 * billing that failed). Each person reads only their own.
 */
export function registerNotifications(deps: Deps): void {
  const { runtime } = deps;
  deps.app.get<{ Querystring: { companyId?: string } }>('/v1/notifications', async (req, reply) => {
    const a = await deps.actorOf(req, reply);
    if (!a) return reply;
    const companyId = String(req.query.companyId ?? '');
    if (!inCompany(a.companyIds, companyId)) return reply.code(403).send({ error: 'forbidden' });
    return withSession(
      runtime,
      { principalId: a.userId, companyIds: [companyId] },
      async (c) =>
        (
          await c.query(
            'select id, text, form, record_id, read_at, created_at from core.notification where company_id = $1 and user_id = $2 order by created_at desc limit 50',
            [companyId, a.userId],
          )
        ).rows,
    );
  });
  deps.app.post<{ Querystring: { companyId?: string } }>(
    '/v1/notifications/read',
    async (req, reply) => {
      const a = await deps.actorOf(req, reply);
      if (!a) return reply;
      const companyId = String(req.query.companyId ?? '');
      if (!inCompany(a.companyIds, companyId)) return reply.code(403).send({ error: 'forbidden' });
      await withSession(runtime, { principalId: a.userId, companyIds: [companyId] }, (c) =>
        c.query(
          'update core.notification set read_at = now() where company_id = $1 and user_id = $2 and read_at is null',
          [companyId, a.userId],
        ),
      );
      return { ok: true };
    },
  );
}
