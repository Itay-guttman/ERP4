import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
const L = (he: string, en: string) => ({ he, en });

const as = (user: string, companies: string[]) => ({
  'x-erp4-user': user,
  'x-erp4-companies': companies.join(','),
});

const plan = {
  title: 'Vendors and orders',
  operations: [
    {
      op: 'add_entity',
      entity: 'vendor',
      label: L('ספק', 'Vendor'),
      fields: [
        { key: 'name', type: 'short_text', label: L('שם', 'Name'), required: true },
        { key: 'priority', type: 'priority', label: L('עדיפות', 'Priority') },
      ],
    },
    {
      op: 'add_child_entity',
      parent: 'vendor',
      entity: 'purchase_order',
      label: L('הזמנה', 'Order'),
      fields: [{ key: 'qty', type: 'integer', label: L('כמות', 'Qty'), required: true }],
    },
    { op: 'add_form', form: 'vendors', entity: 'vendor', label: L('ספקים', 'Vendors') },
    {
      op: 'add_form',
      form: 'vendor_orders',
      entity: 'purchase_order',
      label: L('הזמנות', 'Orders'),
      parentForm: 'vendors',
    },
  ],
};

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('REST API', () => {
  it('refuses requests without identity when dev auth is off', async () => {
    const locked = buildApp({ runtime: db.pool }, { devAuth: false });
    const r = await locked.inject({ method: 'GET', url: '/v1/meta/entities' });
    expect(r.statusCode).toBe(401);
    await locked.close();
  });

  it('only owners may change the schema', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/changesets',
      headers: as(seed.users.accountant, [seed.companies.il]),
      payload: { plan },
    });
    expect(r.statusCode).toBe(403);
  });

  it('builds tables through propose, dry-run, approve, apply, then serves CRUD with audit and isolation', async () => {
    const owner = as(seed.users.owner, [seed.companies.il]);
    const proposed = await app.inject({
      method: 'POST',
      url: '/v1/changesets',
      headers: owner,
      payload: { source: 'click', plan },
    });
    expect(proposed.statusCode).toBe(201);
    const { id, planHash } = proposed.json() as { id: string; planHash: string };
    expect(
      (
        await app.inject({ method: 'POST', url: `/v1/changesets/${id}/dry-run`, headers: owner })
      ).json(),
    ).toEqual({ ok: true });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/changesets/${id}/approve`,
          headers: owner,
          payload: { planHash },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/changesets/${id}/apply`,
          headers: owner,
          payload: { planHash },
        })
      ).json(),
    ).toEqual({ status: 'applied', version: 1 });

    const create = await app.inject({
      method: 'POST',
      url: '/v1/data/vendor',
      headers: { ...owner, 'idempotency-key': 'v-1' },
      payload: { companyId: seed.companies.il, values: { name: 'ספק ראשון', priority: 'high' } },
    });
    expect(create.statusCode).toBe(201);
    const vendor = (create.json() as { result: { id: string } }).result;
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/data/vendor',
      headers: { ...owner, 'idempotency-key': 'v-1' },
      payload: { companyId: seed.companies.il, values: { name: 'ספק ראשון', priority: 'high' } },
    });
    expect(replay.statusCode).toBe(200);

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/data/vendor',
      headers: { ...owner, 'idempotency-key': 'v-2' },
      payload: {
        companyId: seed.companies.il,
        values: { name: 'x', priority: 'urgent', id: 'nope' },
      },
    });
    expect(bad.statusCode).toBe(400);

    await app.inject({
      method: 'POST',
      url: '/v1/data/purchase_order',
      headers: { ...owner, 'idempotency-key': 'po-1' },
      payload: { companyId: seed.companies.il, values: { vendor_id: vendor.id, qty: 12 } },
    });
    const orders = await app.inject({
      method: 'GET',
      url: `/v1/data/purchase_order?parentId=${vendor.id}`,
      headers: owner,
    });
    expect((orders.json() as { rows: { qty: string }[] }).rows.map((r) => Number(r.qty))).toEqual([
      12,
    ]);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/v1/data/vendor/${vendor.id}`,
      headers: { ...owner, 'idempotency-key': 'v-3' },
      payload: { values: { priority: 'low' } },
    });
    expect((patched.json() as { result: { priority: string } }).result.priority).toBe('low');
    const audit = await db.adminPool.query(
      "select before, after from audit.command_log where command = 'data.update'",
    );
    expect(audit.rows[0]).toEqual({ before: { priority: 'high' }, after: { priority: 'low' } });

    const us = await app.inject({
      method: 'GET',
      url: '/v1/data/vendor',
      headers: as(seed.users.owner, [seed.companies.us]),
    });
    expect((us.json() as { rows: unknown[] }).rows).toEqual([]);

    const spec = await app.inject({ method: 'GET', url: '/v1/openapi.json', headers: owner });
    const forms = await app.inject({ method: 'GET', url: '/v1/meta/forms', headers: owner });
    expect(
      (forms.json() as { forms: { key: string; parent_form: string | null }[] }).forms.map((f) => [
        f.key,
        f.parent_form,
      ]),
    ).toEqual([
      ['vendor_orders', 'vendors'],
      ['vendors', null],
    ]);
    const ents = await app.inject({ method: 'GET', url: '/v1/meta/entities', headers: owner });
    expect(ents.statusCode).toBe(200);
    expect(Object.keys((spec.json() as { paths: object }).paths)).toContain('/v1/data/vendor');
  });

  it('returns 404 for unknown entities and rejects invalid plans with 422', async () => {
    const owner = as(seed.users.owner, [seed.companies.il]);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/data/nothing_here', headers: owner }))
        .statusCode,
    ).toBe(404);
    const r = await app.inject({
      method: 'POST',
      url: '/v1/changesets',
      headers: owner,
      payload: {
        plan: {
          title: 'x',
          operations: [
            {
              op: 'add_field',
              entity: 'ghost',
              field: { key: 'f1', type: 'integer', label: L('א', 'A') },
            },
          ],
        },
      },
    });
    expect(r.statusCode).toBe(422);
  });
});
