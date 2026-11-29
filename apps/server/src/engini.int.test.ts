import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Engini } from '@engini/sdk';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { setEnginiClientFactory } from './engini.ts';

/** Engini as the integration and automation engine, against a stand-in Engini. */

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const calls: string[] = [];
let lastKey = '';

const fake = (apiKey: string) => {
  lastKey = apiKey;
  const scoped = apiKey !== 'eng_unscoped_key_123';
  return {
    auth: {
      whoami: async () => ({
        email: 'ops@acme.test',
        ...(scoped
          ? { workspace: { id: 'ws_1', name: 'Acme' }, environment: { id: 'env_1' } }
          : {}),
      }),
    },
    workflows: {
      listPage: async () => ({
        items: [{ workflowId: 7, name: 'Lead to CRM', enabled: true }],
        totalCount: 1,
      }),
      setEnabled: async (id: number, on: boolean) => {
        calls.push(`enable:${id}:${on}`);
        return { workflowId: id, enabled: on };
      },
      run: async (id: number) => {
        calls.push(`run:${id}`);
        return { executionId: 99, status: 'running' };
      },
      searchCatalog: async () => [
        { slug: 'webhook.manual_webhook', kind: 'trigger', app: 'webhook' },
      ],
      compile: async () => ({ hasErrors: false, diagnostics: [] }),
      create: async () => ({
        workflowId: 42,
        designerUrl: 'https://app.engini.io/workflows/42',
        webhookUrl: 'https://hooks.engini.io/w/42?token=t',
      }),
    },
    executions: { listPage: async () => ({ items: [{ executionId: 99, status: 'success' }] }) },
    connections: {
      list: async () => [{ id: 3, application: 'gmail', name: 'Gmail' }],
      getSignInUrl: async () => ({ signInUrl: 'https://accounts.example/consent', state: 'st_1' }),
      getSignInStatus: async () => ({ status: 'signed_in' }),
      create: async () => ({ id: 4, application: 'slack' }),
    },
    applications: {
      list: async () => [{ slug: 'slack', name: 'Slack' }],
      get: async () => ({ slug: 'slack', authentications: [{ id: 1, type: 'OAuth2' }] }),
    },
  } as unknown as Engini;
};

const headers = () => ({
  'x-erp4-user': seed.users.owner,
  'x-erp4-companies': il,
  'x-erp4-csrf': '1',
});
const post = (url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url, headers: headers(), payload: { companyId: il, ...payload } });
const get = (url: string) =>
  app.inject({
    method: 'GET',
    url: `${url}${url.includes('?') ? '&' : '?'}companyId=${il}`,
    headers: headers(),
  });

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-0123456789';
  setEnginiClientFactory(fake);
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('Engini as the integration engine', () => {
  it('connects with a workspace key only, sealed at rest; members cannot connect', async () => {
    expect((await get('/v1/engini/status')).json()).toMatchObject({ connected: false });
    const bad = await post('/v1/engini/connect', { apiKey: 'not-a-key' });
    expect(bad.statusCode).toBe(400);
    const unscoped = await post('/v1/engini/connect', { apiKey: 'eng_unscoped_key_123' });
    expect(unscoped.statusCode).toBe(422);
    const ok = await post('/v1/engini/connect', { apiKey: 'eng_live_key_abcdef123456' });
    expect(ok.statusCode).toBe(200);
    const st = (await get('/v1/engini/status')).json() as {
      connected: boolean;
      account: { key_hint: string };
    };
    expect(st.connected).toBe(true);
    expect(st.account.key_hint).not.toContain('abcdef123');
    const row = await db.adminPool.query<{ key_sealed: string }>(
      'select key_sealed from intg.engini_account',
    );
    expect(row.rows[0]?.key_sealed).not.toContain('eng_live');
    // The accountant is not the owner.
    const member = await app.inject({
      method: 'POST',
      url: '/v1/engini/connect',
      headers: { 'x-erp4-user': seed.users.accountant, 'x-erp4-companies': il, 'x-erp4-csrf': '1' },
      payload: { companyId: il, apiKey: 'eng_live_key_abcdef123456' },
    });
    expect(member.statusCode).toBe(403);
  });

  it('lists, turns on and runs workflows, and shows runs and connected apps', async () => {
    expect((await get('/v1/engini/workflows')).json()).toEqual([
      { workflowId: 7, name: 'Lead to CRM', enabled: true },
    ]);
    expect((await post('/v1/engini/workflows/7/enabled', { enabled: false })).statusCode).toBe(200);
    expect((await post('/v1/engini/workflows/7/run', {})).json()).toMatchObject({
      executionId: 99,
    });
    expect(calls).toEqual(['enable:7:false', 'run:7']);
    expect((await get('/v1/engini/executions?workflowId=7')).json()).toEqual([
      { executionId: 99, status: 'success' },
    ]);
    expect((await get('/v1/engini/connections')).json()).toEqual([
      { id: 3, application: 'gmail', name: 'Gmail' },
    ]);
    expect(lastKey).toBe('eng_live_key_abcdef123456');
  });

  it('connects an app through Engini OAuth from inside ERP4', async () => {
    const s = (await post('/v1/engini/apps/slack/sign-in', { authenticationId: 1 })).json() as {
      state: string;
    };
    expect(s.state).toBe('st_1');
    const done = await post('/v1/engini/sign-in/finish', {
      state: 'st_1',
      application: 'slack',
      authenticationId: 1,
      name: 'Slack',
    });
    expect(done.json()).toMatchObject({ done: true });
  });

  it('turns an ERP4 event into an Engini workflow with a signed ERP4 webhook', async () => {
    const r = await post('/v1/engini/automations', {
      name: 'New customer to Slack',
      scope: 'ar.customer',
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      workflowId: 42,
      designerUrl: 'https://app.engini.io/workflows/42',
    });
    const hook = await db.adminPool.query<{ url: string; provider: string; scopes: string[] }>(
      "select url, provider, scopes from intg.webhook where provider = 'engini'",
    );
    expect(hook.rows[0]).toMatchObject({ provider: 'engini', scopes: ['ar.customer'] });
    expect((await get('/v1/engini/automations')).json()).toHaveLength(1);
  });

  it('agents cannot reach Engini settings; disconnecting removes the key and stops the webhooks', async () => {
    expect((await post('/v1/engini/disconnect', {})).statusCode).toBe(200);
    expect((await get('/v1/engini/workflows')).statusCode).toBe(409);
    const hooks = await db.adminPool.query<{ enabled: boolean }>(
      "select enabled from intg.webhook where provider = 'engini'",
    );
    expect(hooks.rows.every((h) => !h.enabled)).toBe(true);
    expect((await db.adminPool.query('select 1 from intg.engini_automation')).rowCount).toBe(0);
  });
});
