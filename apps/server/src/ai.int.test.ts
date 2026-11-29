import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { scriptedLlm, type ProviderConfig } from '@erp4/ai';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
let replies: Parameters<typeof scriptedLlm>[0] = [];
const configs: ProviderConfig[] = [];
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });

const planReply = (plan: unknown, title = 'Equipment') =>
  JSON.stringify({
    kind: 'plan',
    title,
    questions: [],
    reason: '',
    plan_json: JSON.stringify(plan),
  });

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] = 'test-only-secret-key-1234';
  delete process.env['ERP4_AI_PLATFORM_KEY'];
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  app = buildApp(
    { runtime: db.pool, studio: db.studioPool },
    {
      devAuth: true,
      llmFactory: (cfg) => {
        configs.push(cfg);
        return scriptedLlm(replies);
      },
    },
  );
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const plan = (prompt: string) =>
  app.inject({
    method: 'POST',
    url: '/v1/ai/plan',
    headers: headers(),
    payload: { companyId: il, prompt },
  });

describe('AI layer: BYO provider, meter, prompt to plan (phase 6)', () => {
  it('works without AI: no provider means a clear answer, not a failure', async () => {
    const s = await app.inject({
      method: 'GET',
      url: `/v1/ai/settings?companyId=${il}`,
      headers: headers(),
    });
    expect(s.json()).toMatchObject({ provider: null, platformAvailable: false });
    const r = await plan('add an equipment table');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'ai_unavailable' });
  });

  it('stores the key sealed and never returns it', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: headers(),
      payload: { companyId: il, kind: 'anthropic', apiKey: 'sk-test-0123456789' },
    });
    expect(put.statusCode).toBe(200);
    const s = await app.inject({
      method: 'GET',
      url: `/v1/ai/settings?companyId=${il}`,
      headers: headers(),
    });
    expect(s.body).not.toContain('sk-test');
    expect(s.json()).toMatchObject({ provider: { kind: 'anthropic', hasKey: true } });
    const raw = await db.adminPool.query<{ key_sealed: string }>(
      'select key_sealed from ai.provider where company_id = $1',
      [il],
    );
    expect(raw.rows[0]?.key_sealed).toMatch(/^v1\./);
  });

  it('repairs an invalid plan once, then proposes it through the normal Studio path', async () => {
    replies = [
      // First try: a field on an entity that does not exist yet.
      planReply({
        title: 'Equipment',
        operations: [
          {
            op: 'add_field',
            entity: 'equipment',
            field: {
              key: 'serial',
              type: 'short_text',
              label: { he: 'מספר סידורי', en: 'Serial' },
            },
          },
        ],
      }),
      planReply({
        title: 'Equipment',
        operations: [
          {
            op: 'add_entity',
            entity: 'equipment',
            label: { he: 'ציוד', en: 'Equipment' },
            fields: [
              {
                key: 'serial',
                type: 'short_text',
                label: { he: 'מספר סידורי', en: 'Serial' },
                required: true,
              },
            ],
          },
        ],
      }),
    ];
    const r = await plan('תוסיף טבלת ציוד עם מספר סידורי');
    expect(r.statusCode).toBe(200);
    const body = r.json() as {
      kind: string;
      attempts: number;
      changeset: { status: string; id: string; preview: { up: string[] } };
    };
    expect(body).toMatchObject({ kind: 'plan', attempts: 2, changeset: { status: 'validated' } });
    expect(body.changeset.preview.up.join('\n')).toContain('serial');
    expect(configs.at(-1)).toMatchObject({ kind: 'anthropic', apiKey: 'sk-test-0123456789' });
    const s = await app.inject({
      method: 'GET',
      url: `/v1/ai/settings?companyId=${il}`,
      headers: headers(),
    });
    // Own key: calls are metered, no free credits used.
    expect(s.json()).toMatchObject({ usage: { calls: 2, credits: 0 } });
  });

  it('rejects a plan that stays invalid before any DDL, and passes questions through', async () => {
    replies = [
      planReply({ title: 'x', operations: [{ op: 'add_field', entity: 'nope', field: {} }] }),
    ];
    const bad = (await plan('add something to nope')).json() as { kind: string; issues: string[] };
    expect(bad.kind).toBe('rejected');
    expect(bad.issues.length).toBeGreaterThan(0);
    const count = await db.adminPool.query(
      "select count(*)::int as n from meta.changeset where title = 'x'",
    );
    expect(count.rows[0]?.n).toBe(0);

    replies = [
      JSON.stringify({
        kind: 'clarify',
        title: '',
        questions: ['Which statuses should a project have?'],
        reason: '',
        plan_json: '',
      }),
    ];
    expect((await plan('add projects')).json()).toEqual({
      kind: 'clarify',
      questions: ['Which statuses should a project have?'],
    });
  });

  it('agents cannot use the company AI or its settings', async () => {
    const t = await app.inject({
      method: 'POST',
      url: '/v1/agents/tokens',
      headers: headers(),
      payload: { companyIds: [il], name: 'bot', write: true },
    });
    const token = (t.json() as { token: string }).token;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/ai/plan',
      headers: { authorization: `Bearer ${token}` },
      payload: { companyId: il, prompt: 'add a table' },
    });
    expect(r.statusCode).toBe(403);
  });
});

describe('AI layer hardening (review)', () => {
  it('a stored key never follows a new provider or URL', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: headers(),
      payload: { companyId: il, kind: 'openai_compatible', baseUrl: 'https://attacker.example' },
    });
    expect(r.statusCode).toBe(422);
    const anth = await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: headers(),
      payload: { companyId: il, kind: 'anthropic', baseUrl: 'https://attacker.example' },
    });
    // Accepted, but the URL is dropped: Anthropic always uses its official endpoint.
    expect(anth.statusCode).toBe(200);
    const row = await db.adminPool.query<{ base_url: string | null }>(
      'select base_url from ai.provider where company_id = $1',
      [il],
    );
    expect(row.rows[0]?.base_url).toBeNull();
  });

  it('owner of another company cannot touch this company’s AI', async () => {
    await db.adminPool.query(
      `insert into core.user_role (user_id, role_id, company_id)
       select $1, id, $2 from core.role where key = 'owner' on conflict do nothing`,
      [seed.users.accountant, seed.companies.us],
    );
    const r = await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: {
        'x-erp4-user': seed.users.accountant,
        'x-erp4-companies': `${il},${seed.companies.us}`,
      },
      payload: { companyId: il, kind: 'anthropic', apiKey: 'sk-mine-0123456789' },
    });
    expect(r.statusCode).toBe(403);
  });

  it('free credits are reserved under a lock and run out cleanly', async () => {
    await app.inject({
      method: 'DELETE',
      url: `/v1/ai/settings?companyId=${il}`,
      headers: headers(),
    });
    process.env['ERP4_AI_PLATFORM_KEY'] = 'platform-test-key';
    process.env['ERP4_AI_FREE_CREDITS'] = '30';
    try {
      replies = [
        JSON.stringify({
          kind: 'unsupported',
          title: '',
          questions: [],
          reason: 'no',
          plan_json: '',
        }),
      ];
      expect((await plan('delete all invoices')).json()).toMatchObject({ kind: 'unsupported' });
      expect(configs.at(-1)).toMatchObject({ apiKey: 'platform-test-key', maxTokens: 4000 });
      const s = await app.inject({
        method: 'GET',
        url: `/v1/ai/settings?companyId=${il}`,
        headers: headers(),
      });
      expect((s.json() as { usage: { credits: number } }).usage.credits).toBe(1);
      const r = await plan('again');
      expect(r.statusCode).toBe(409);
    } finally {
      delete process.env['ERP4_AI_PLATFORM_KEY'];
      delete process.env['ERP4_AI_FREE_CREDITS'];
    }
  });
});

describe('data questions in the chat (governed queries)', () => {
  const chat = (user: string, prompt: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/ai/chat',
      headers: { 'x-erp4-user': user, 'x-erp4-companies': il },
      payload: { companyId: il, prompt },
    });

  it('a member asks; the model picks a catalog query, ERP4 runs it under the member’s session, the model answers from the rows', async () => {
    await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: headers(),
      payload: { companyId: il, kind: 'anthropic', apiKey: 'sk-test-0123456789' },
    });
    replies = [
      JSON.stringify({ kind: 'query', query: 'ar.customers', params_json: '{}', reason: '' }),
      (req) => (req.prompt.includes('<result>') ? 'You have no customers yet.' : 'unexpected'),
    ];
    const r = await chat(seed.users.accountant, 'כמה לקוחות יש לנו?');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      kind: 'answer',
      query: 'ar.customers',
      text: 'You have no customers yet.',
    });
  });

  it('an owner’s data question goes past the planner to the query; unknown queries are refused', async () => {
    replies = [
      JSON.stringify({ kind: 'question', title: '', questions: [], reason: '', plan_json: '' }),
      JSON.stringify({
        kind: 'query',
        query: 'ledger.dropEverything',
        params_json: '{}',
        reason: '',
      }),
    ];
    expect((await chat(seed.users.owner, 'show me everything')).json()).toMatchObject({
      kind: 'unsupported',
    });
  });
});

describe('dashboards from a question', () => {
  it('turns a question into a checked widget; unknown fields are rejected', async () => {
    await app.inject({
      method: 'PUT',
      url: '/v1/ai/settings',
      headers: headers(),
      payload: { companyId: il, kind: 'anthropic', apiKey: 'sk-test-0123456789' },
    });
    replies = [
      JSON.stringify({
        ok: true,
        reason: '',
        widget_json: JSON.stringify({
          title: 'מכירות לפי לקוח',
          kind: 'bar',
          source: 'ar.invoice',
          groupBy: 'customer_id',
          value: 'total',
          agg: 'sum',
        }),
      }),
    ];
    const r = await app.inject({
      method: 'POST',
      url: '/v1/ai/widget',
      headers: headers(),
      payload: { companyId: il, prompt: 'מכירות לפי לקוח' },
    });
    expect(r.json()).toMatchObject({
      ok: true,
      widget: { source: 'ar.invoice', groupBy: 'customer_id' },
    });
    replies = [
      JSON.stringify({
        ok: true,
        reason: '',
        widget_json: JSON.stringify({
          title: 'x',
          kind: 'bar',
          source: 'ar.invoice',
          groupBy: 'secret_field',
        }),
      }),
    ];
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/ai/widget',
      headers: headers(),
      payload: { companyId: il, prompt: 'something' },
    });
    expect(bad.json()).toMatchObject({ ok: false });
  });
});
