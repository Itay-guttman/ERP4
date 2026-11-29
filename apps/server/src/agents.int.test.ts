import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const user = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const mcp = async (h: Record<string, string>, method: string, params: unknown) =>
  (
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...h,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    })
  ).json() as {
    result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
  };
const newToken = async (body: Record<string, unknown>) => {
  const r = await app.inject({
    method: 'POST',
    url: '/v1/agents/tokens',
    headers: user(),
    payload: { companyIds: [il], ...body },
  });
  expect(r.statusCode).toBe(201);
  return r.json() as { id: string; token: string };
};

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  await withSession(db.pool, { principalId: seed.users.owner, companyIds: [il] }, async (c) => {
    const m = await setupCompanyLedger(c, { companyId: il, functionalCurrency: 'ILS', year: 2026 });
    const a = (k: string) => m.get(k) as string;
    await setupAr(c, il, {
      ar: a('1300'),
      arForeign: a('1310'),
      sales: a('4100'),
      outputVat: a('2200'),
    });
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('agent access (headless, API tokens)', () => {
  it('a read-only token reads through REST and MCP but cannot write', async () => {
    const { token } = await newToken({ name: 'reporting agent' });
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(token) });
    expect(me.json()).toMatchObject({
      kind: 'agent',
      token: { name: 'reporting agent', write: false },
    });
    const tb = await app.inject({
      method: 'GET',
      url: `/v1/queries/ledger.trialBalance?companyId=${il}`,
      headers: bearer(token),
    });
    expect(tb.statusCode).toBe(200);
    const write = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.createCustomer',
      headers: { ...bearer(token), 'idempotency-key': 'x1' },
      payload: { companyId: il, code: 'A1', nameHe: 'א', nameEn: 'A', currency: 'ILS' },
    });
    expect(write.statusCode).toBe(403);
    const tools =
      (await mcp(bearer(token), 'tools/list', {})).result.tools?.map((t) => t.name) ?? [];
    expect(tools).toContain('ledger_trialBalance');
    expect(tools).not.toContain('ar_createCustomer');
    // Tokens are managed by people only.
    const mint = await app.inject({
      method: 'POST',
      url: '/v1/agents/tokens',
      headers: bearer(token),
      payload: { name: 'x', companyIds: [il] },
    });
    expect(mint.statusCode).toBe(403);
  });

  it('a write token limited to one command runs it (audited as the agent) and nothing else; revoked tokens stop working', async () => {
    const { id, token } = await newToken({
      name: 'crm agent',
      write: true,
      commands: ['ar.createCustomer'],
    });
    const tools =
      (await mcp(bearer(token), 'tools/list', {})).result.tools?.map((t) => t.name) ?? [];
    expect(tools).toContain('ar_createCustomer');
    expect(tools).not.toContain('ar_issueInvoice');
    const res = await mcp(bearer(token), 'tools/call', {
      name: 'ar_createCustomer',
      arguments: {
        companyId: il,
        code: 'AG1',
        nameHe: 'לקוח מסוכן',
        nameEn: 'Agent customer',
        currency: 'ILS',
        idempotencyKey: 'agent-create-1',
      },
    });
    expect(res.result.isError).toBeFalsy();
    const audit = await db.adminPool.query<{ principal_type: string; on_behalf_of: string }>(
      "select principal_type, on_behalf_of from audit.command_log where command = 'ar.createCustomer' order by seq desc limit 1",
    );
    expect(audit.rows[0]).toMatchObject({
      principal_type: 'agent',
      on_behalf_of: seed.users.owner,
    });
    const other = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.issueInvoice',
      headers: { ...bearer(token), 'idempotency-key': 'x2' },
      payload: { companyId: il },
    });
    expect(other.statusCode).toBe(403);
    await app.inject({ method: 'POST', url: `/v1/agents/tokens/${id}/revoke`, headers: user() });
    const after = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(token) });
    expect(after.statusCode).toBe(401);
  });

  it('cannot reach other companies; the catalog and OpenAPI describe every command and query', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/agents/tokens',
      headers: user(),
      payload: { name: 'x', companyIds: [seed.companies.us] },
    });
    expect(bad.statusCode).toBe(403);
    const cat = (
      await app.inject({ method: 'GET', url: '/v1/catalog', headers: user() })
    ).json() as { commands: { name: string; input: unknown }[]; queries: { name: string }[] };
    expect(cat.commands.map((c) => c.name)).toContain('purch.createPO');
    expect(cat.queries.map((q) => q.name)).toContain('inv.valuation');
    const api = (
      await app.inject({ method: 'GET', url: '/v1/openapi.json', headers: user() })
    ).json() as { paths: Record<string, unknown> };
    expect(api.paths['/v1/commands/sales.createSO']).toBeDefined();
    expect(api.paths['/v1/inv/valuation']).toBeDefined();
  });

  it('review fixes: tokens follow membership, cannot write automation rules, and long keys work', async () => {
    const { token } = await newToken({ name: 'rules agent', write: true });
    const rule = await app.inject({
      method: 'POST',
      url: '/v1/commands/auto.rule.create',
      headers: { ...bearer(token), 'idempotency-key': 'r1' },
      payload: {
        companyId: il,
        name: 'x',
        trigger: 'daily',
        command: 'ar.createCustomer',
        input_json: '{}',
      },
    });
    // Rules are not built in (automations run through Engini): nothing to run.
    expect(rule.statusCode).toBe(404);
    // A 200-character Idempotency-Key still fits every module's operation key.
    const longKey = 'k'.repeat(200);
    const cust = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.createCustomer',
      headers: { ...user(), 'idempotency-key': 'c-long' },
      payload: { companyId: il, code: 'LK', nameHe: 'ל', nameEn: 'L', currency: 'ILS' },
    });
    const inv = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.issueInvoice',
      headers: { ...user(), 'idempotency-key': longKey },
      payload: {
        companyId: il,
        customerId: (cust.json() as { result: { id: string } }).result.id,
        issueDate: '2026-06-01',
        currency: 'ILS',
        lines: [{ description: 'x', quantity: '1', unitPrice: '10', taxCode: 'VAT' }],
      },
    });
    expect(inv.statusCode).toBe(201);
    // Removing the user from the company cuts the token off.
    await db.adminPool.query('delete from core.user_role where user_id = $1 and company_id = $2', [
      seed.users.owner,
      il,
    ]);
    try {
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(token) });
      expect(me.statusCode).toBe(401);
    } finally {
      await db.adminPool.query(
        "insert into core.user_role (user_id, company_id, role_id) select $1, $2, id from core.role where key = 'owner'",
        [seed.users.owner, il],
      );
    }
  });
});
