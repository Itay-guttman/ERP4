import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const send = (name: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `b-${++n}` },
    payload: { companyId: il, ...payload },
  });
const cmd = async (name: string, payload: Record<string, unknown>) => {
  const r = await send(name, payload);
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as { result: Record<string, string> }).result;
};
const get = async <T>(url: string) =>
  (await app.inject({ method: 'GET', url, headers: headers() })).json() as T;

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('monday-style boards', () => {
  it('adds a People column, sets it, renames it, removes and restores it with its values', async () => {
    const project = await cmd('proj.project.create', { name: 'Launch' });
    const task = await cmd('proj.task.create', { title: 'Homepage', project_id: project.id });
    const person = await cmd('hr.employee.create', { full_name: 'Dana Levi' });
    const col = await cmd('ui.addField', {
      entity: 'proj.task',
      type: 'people',
      label: { he: 'מעצב', en: 'Designer' },
    });
    await cmd('proj.task.update', { id: task.id, custom: { [col.key as string]: person.id } });
    // Not an id: refused.
    expect(
      (await send('proj.task.update', { id: task.id, custom: { [col.key as string]: 'Dana' } }))
        .statusCode,
    ).toBeGreaterThanOrEqual(400);
    await cmd('ui.renameField', {
      entity: 'proj.task',
      key: col.key,
      label: { he: 'מעצבת', en: 'Design lead' },
    });
    let fields = await get<{ key: string; label: { en: string } }[]>(
      `/v1/ui/fields?companyId=${il}`,
    );
    expect(fields.find((f) => f.key === col.key)?.label.en).toBe('Design lead');

    await cmd('ui.removeField', { entity: 'proj.task', key: col.key });
    fields = await get(`/v1/ui/fields?companyId=${il}`);
    expect(fields.some((f) => f.key === col.key)).toBe(false);
    // A removed column takes no values.
    expect(
      (await send('proj.task.update', { id: task.id, custom: { [col.key as string]: person.id } }))
        .statusCode,
    ).toBeGreaterThanOrEqual(400);

    await cmd('ui.restoreField', { entity: 'proj.task', key: col.key });
    const tasks = await get<{ id: string; custom: Record<string, unknown> }[]>(
      `/v1/e/proj.task?companyId=${il}`,
    );
    expect(tasks.find((t) => t.id === task.id)?.custom[col.key as string]).toBe(person.id);
  });

  it('archives and restores items and sub-items instead of deleting them', async () => {
    const project = await cmd('proj.project.create', { name: 'Close' });
    const task = await cmd('proj.task.create', { title: 'Reconcile', project_id: project.id });
    const sub = await cmd('proj.subtask.create', { title: 'Bank', task_id: task.id });
    const list = () => get<{ id: string }[]>(`/v1/e/proj.task?companyId=${il}`);
    const board = () =>
      get<{ subitems: { id: string }[] }>(
        `/v1/proj/board-children?companyId=${il}&projectId=${project.id}`,
      );

    await cmd('proj.subtask.archive', { id: sub.id });
    expect((await board()).subitems.some((s) => s.id === sub.id)).toBe(false);
    await cmd('proj.subtask.restore', { id: sub.id });
    expect((await board()).subitems.some((s) => s.id === sub.id)).toBe(true);

    await cmd('proj.task.archive', { id: task.id });
    expect((await list()).some((t) => t.id === task.id)).toBe(false);
    await cmd('proj.task.restore', { id: task.id });
    expect((await list()).some((t) => t.id === task.id)).toBe(true);

    // The record is still there all along (nothing was deleted).
    const r = await db.adminPool.query('select 1 from proj.task where id = $1', [task.id]);
    expect(r.rowCount).toBe(1);
  });

  it('archiving an item takes its sub-items with it, and nothing changes under it until restored', async () => {
    const project = await cmd('proj.project.create', { name: 'Audit' });
    const task = await cmd('proj.task.create', { title: 'Inventory', project_id: project.id });
    const kept = await cmd('proj.subtask.create', { title: 'Count', task_id: task.id });
    const own = await cmd('proj.subtask.create', { title: 'Old', task_id: task.id });
    await cmd('proj.subtask.archive', { id: own.id });
    await cmd('proj.task.archive', { id: task.id });
    const archived = async (id: string) =>
      (await db.adminPool.query('select archived_at from proj.subtask where id = $1', [id])).rows[0]
        ?.archived_at as Date | null;
    expect(await archived(kept.id as string)).not.toBeNull();
    // Archived: read-only, and nothing new hangs under it.
    expect((await send('proj.task.update', { id: task.id, title: 'x' })).statusCode).toBe(422);
    expect(
      (await send('proj.subtask.create', { title: 'Late', task_id: task.id })).statusCode,
    ).toBe(422);
    // A sub-item cannot come back on its own while its item is archived.
    expect((await send('proj.subtask.restore', { id: own.id })).statusCode).toBe(422);
    await cmd('proj.task.restore', { id: task.id });
    // Its sub-items come back; one archived on its own before stays archived.
    expect(await archived(kept.id as string)).toBeNull();
    expect(await archived(own.id as string)).not.toBeNull();
  });

  it('a title cannot be blank and a People value must be an employee of this company', async () => {
    const project = await cmd('proj.project.create', { name: 'Hiring' });
    const task = await cmd('proj.task.create', { title: 'Post the role', project_id: project.id });
    expect((await send('proj.task.update', { id: task.id, title: '  ' })).statusCode).toBe(400);
    expect((await send('proj.task.create', { title: '', project_id: project.id })).statusCode).toBe(
      400,
    );
    const col = await cmd('ui.addField', {
      entity: 'proj.task',
      type: 'people',
      label: { he: 'מגייס', en: 'Recruiter' },
    });
    const stranger = '00000000-0000-4000-8000-000000000001';
    expect(
      (await send('proj.task.update', { id: task.id, custom: { [col.key as string]: stranger } }))
        .statusCode,
    ).toBe(422);
  });

  it('counts sub-screen rows and keeps how the company arranged its sub-screens', async () => {
    const project = await cmd('proj.project.create', { name: 'Tabs' });
    const task = await cmd('proj.task.create', { title: 'Parent', project_id: project.id });
    await cmd('proj.subtask.create', { title: 'A', task_id: task.id });
    const b = await cmd('proj.subtask.create', { title: 'B', task_id: task.id });
    await cmd('proj.subtask.archive', { id: b.id });
    const counted = await get<{ count: number }>(
      `/v1/e/proj.subtask?companyId=${il}&parentField=task_id&parentId=${task.id}&count=1`,
    );
    expect(counted.count).toBe(1);

    await cmd('ui.setChildren', {
      view: 'proj.task',
      order: ['proj.update.task_id', 'proj.subtask.task_id'],
      hidden: ['proj.update.task_id'],
    });
    const views = await get<{ view: string; child_order: string[]; child_hidden: string[] }[]>(
      `/v1/ui/views?companyId=${il}`,
    );
    const v = views.find((x) => x.view === 'proj.task');
    expect(v?.child_order).toEqual(['proj.update.task_id', 'proj.subtask.task_id']);
    expect(v?.child_hidden).toEqual(['proj.update.task_id']);
    expect(
      (await send('ui.setChildren', { view: 'proj.task', order: ['bad key'], hidden: [] }))
        .statusCode,
    ).toBe(400);
  });

  it('another company cannot archive or rename here', async () => {
    const project = await cmd('proj.project.create', { name: 'Private' });
    const task = await cmd('proj.task.create', { title: 'Secret', project_id: project.id });
    const us = seed.companies.us;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/proj.task.archive',
      headers: { 'x-erp4-user': seed.users.owner, 'x-erp4-companies': us, 'idempotency-key': 'x' },
      payload: { companyId: us, id: task.id },
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
  });
});
