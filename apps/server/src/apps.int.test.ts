import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
let n = 0;
const send = (name: string, payload: Record<string, unknown>, user?: string) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: {
      'x-erp4-user': user ?? seed.users.owner,
      'x-erp4-companies': il,
      'idempotency-key': `a-${++n}`,
    },
    payload: { companyId: il, ...payload },
  });
const get = async <T>(url: string) =>
  (
    await app.inject({
      method: 'GET',
      url,
      headers: { 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il },
    })
  ).json() as T;

const wms = (over: Record<string, unknown> = {}) => ({
  manifestVersion: 1,
  key: 'wms',
  name: 'WMS',
  description: 'Bins, picking and counts',
  version: '1.0.0',
  url: 'https://wms.example.com',
  access: 'write',
  menu: [{ label: { he: 'מחסן', en: 'Warehouse' }, path: '/' }],
  fields: [
    { entity: 'inv.item', type: 'text', label: { he: 'מיקום', en: 'Bin' } },
    {
      entity: 'sales.so',
      type: 'status',
      label: { he: 'ליקוט', en: 'Pick status' },
      options: [
        { value: 'to_pick', label: { he: 'ללקט', en: 'To pick' }, color: 'gray' },
        { value: 'picked', label: { he: 'לוקט', en: 'Picked' }, color: 'green' },
      ],
    },
  ],
  ...over,
});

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

type Field = { entity: string; key: string; label: { en: string } };
const fields = () => get<Field[]>(`/v1/ui/fields?companyId=${il}`);

describe('ERP4 apps', () => {
  it('installs from a manifest, adds its columns and menu, and reinstalls without duplicates', async () => {
    const r = await send('apps.install', { manifest: wms() });
    expect(r.statusCode, r.body).toBe(201);
    const installed = await get<{ key: string; manifest: { menu: unknown[] } }[]>(
      `/v1/apps?companyId=${il}`,
    );
    expect(installed.map((a) => a.key)).toEqual(['wms']);
    expect(installed[0]?.manifest.menu).toHaveLength(1);
    const bins = (await fields()).filter((f) => f.label.en === 'Bin');
    expect(bins).toHaveLength(1);

    // Installing again (an update) keeps the same columns.
    expect((await send('apps.install', { manifest: wms({ version: '1.1.0' }) })).statusCode).toBe(
      201,
    );
    expect((await fields()).filter((f) => f.label.en === 'Bin')).toHaveLength(1);
  });

  it('uninstall archives its columns and keeps their values; installing again brings them back', async () => {
    const bin = (await fields()).find((f) => f.label.en === 'Bin') as Field;
    expect((await send('apps.uninstall', { key: 'wms' })).statusCode).toBe(201);
    expect(await get(`/v1/apps?companyId=${il}`)).toEqual([]);
    expect((await fields()).some((f) => f.key === bin.key)).toBe(false);
    expect((await send('apps.install', { manifest: wms() })).statusCode).toBe(201);
    expect((await fields()).filter((f) => f.label.en === 'Bin').map((f) => f.key)).toEqual([
      bin.key,
    ]);
  });

  it('an update keeps column types and adds status labels without dropping ones in use', async () => {
    const pick = (await fields()).find((f) => f.label.en === 'Pick status') as Field & {
      options: { value: string }[];
    };
    const base = wms();
    const v2 = wms({
      version: '2.0.0',
      fields: [
        base.fields[0],
        {
          ...base.fields[1],
          options: [
            { value: 'to_pick', label: { he: 'ללקט', en: 'To pick' }, color: 'gray' },
            { value: 'packed', label: { he: 'נארז', en: 'Packed' }, color: 'blue' },
          ],
        },
      ],
    });
    expect((await send('apps.install', { manifest: v2 })).statusCode).toBe(201);
    const after = (await fields()).find((f) => f.key === pick.key) as unknown as {
      options: { value: string }[];
    };
    expect(after.options.map((o) => o.value)).toEqual(['to_pick', 'packed', 'picked']);
    const retyped = wms({
      version: '3.0.0',
      fields: [{ entity: 'inv.item', type: 'number', label: { he: 'מיקום', en: 'Bin' } }],
    });
    expect((await send('apps.install', { manifest: retyped })).statusCode).toBe(422);
  });

  it('refuses bad manifests, unknown screens and people who are not owners', async () => {
    const bad = [
      wms({ url: 'http://wms.example.com' }), // plain http off this machine
      wms({ url: 'https://user:pw@wms.example.com' }),
      wms({ key: 'Bad Key' }),
      wms({ menu: [{ label: { he: 'x', en: 'x' }, path: 'javascript:alert(1)' }] }),
      wms({ extra: true }),
    ];
    for (const m of bad) expect((await send('apps.install', { manifest: m })).statusCode).toBe(400);
    expect(
      (
        await send('apps.install', {
          manifest: wms({
            key: 'xy',
            fields: [{ entity: 'core.user', type: 'text', label: { he: 'א', en: 'A' } }],
          }),
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await send('apps.install', { manifest: wms({ key: 'other' }) }, seed.users.accountant))
        .statusCode,
    ).toBe(403);
  });
});
