import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let acc: Map<string, string>;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': seed.companies.il });

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  acc = await withSession(
    db.pool,
    { principalId: seed.users.owner, companyIds: [seed.companies.il] },
    async (c) => {
      const m = await setupCompanyLedger(c, {
        companyId: seed.companies.il,
        functionalCurrency: 'ILS',
        year: 2026,
      });
      const a = (k: string) => m.get(k) as string;
      await setupAr(c, seed.companies.il, {
        ar: a('1300'),
        arForeign: a('1310'),
        sales: a('4100'),
        outputVat: a('2200'),
      });
      await setupAp(c, seed.companies.il, {
        ap: a('2100'),
        apForeign: a('2110'),
        inputVat: a('1500'),
        nondeductibleVat: a('6150'),
        withholding: a('2300'),
      });
      return m;
    },
  );
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('finance API', () => {
  it('creates a customer and an invoice through commands, idempotently, and the trial balance shows it', async () => {
    const il = seed.companies.il;
    const cust = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.createCustomer',
      headers: { ...headers(), 'idempotency-key': 'c1' },
      payload: { companyId: il, code: 'C1', nameHe: 'לקוח', nameEn: 'Customer', currency: 'ILS' },
    });
    expect(cust.statusCode).toBe(201);
    const customerId = (cust.json() as { result: { id: string } }).result.id;
    const body = {
      companyId: il,
      customerId,
      issueDate: '2026-06-01',
      currency: 'ILS',
      lines: [{ description: 'x', quantity: '1', unitPrice: '100', taxCode: 'VAT' }],
    };
    const inv = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.issueInvoice',
      headers: { ...headers(), 'idempotency-key': 'inv-1' },
      payload: body,
    });
    expect(inv.statusCode).toBe(201);
    const again = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.issueInvoice',
      headers: { ...headers(), 'idempotency-key': 'inv-1' },
      payload: body,
    });
    expect(again.statusCode).toBe(200);
    const tb = await app.inject({
      method: 'GET',
      url: `/v1/ledger/trial-balance?companyId=${il}&asOf=2026-12-31`,
      headers: headers(),
    });
    const rows = (tb.json() as { rows: { code: string; balance: string }[] }).rows;
    expect(rows.find((r) => r.code === '1300')?.balance).toBe('118.00');
    expect(acc.size).toBeGreaterThan(10);
  });

  it('refuses other companies and unknown commands', async () => {
    const r = await app.inject({
      method: 'GET',
      url: `/v1/ar/aging?companyId=${seed.companies.us}`,
      headers: headers(),
    });
    expect(r.statusCode).toBe(403);
    const u = await app.inject({
      method: 'POST',
      url: '/v1/commands/ledger.post',
      headers: { ...headers(), 'idempotency-key': 'z' },
      payload: {},
    });
    expect(u.statusCode).toBe(404);
  });

  it('serves MCP tools generated from the catalog, scoped to the caller', async () => {
    const mcpHeaders = {
      ...headers(),
      accept: 'application/json, text/event-stream',
      host: 'localhost:3000',
      'content-type': 'application/json',
    };
    const init = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      },
    });
    expect(init.statusCode).toBe(200);
    const list = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    const names = (list.json() as { result: { tools: { name: string }[] } }).result.tools
      .map((t) => t.name)
      .sort();
    // Generated from the catalog: reads, plus write tools for a signed-in user.
    for (const n of [
      'ledger_trialBalance',
      'ar_aging',
      'ap_aging',
      'inv_valuation',
      'explain_entry',
      'describe_capabilities',
      'ar_issueInvoice',
    ])
      expect(names).toContain(n);
    const call = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: mcpHeaders,
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'ledger_trialBalance',
          arguments: { companyId: seed.companies.us, asOf: '2026-12-31' },
        },
      },
    });
    expect(JSON.stringify(call.json())).toMatch(/not allowed/);
  });

  it('business-rule refusals are 422 with a message, not 500', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/ar.issueInvoice',
      headers: { ...headers(), 'idempotency-key': 'bad-1' },
      payload: {
        companyId: seed.companies.il,
        customerId: '00000000-0000-4000-8000-000000000999',
        issueDate: '2026-06-01',
        currency: 'ILS',
        lines: [{ description: 'x', quantity: '1', unitPrice: '1', taxCode: 'VAT' }],
      },
    });
    expect(r.statusCode).toBe(422);
    expect((r.json() as { message: string }).message).toMatch(/customer not found/);
  });

  it('MCP refuses unexpected Host headers (DNS rebinding)', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...headers(),
        host: 'evil.example:3000',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
  });
});
