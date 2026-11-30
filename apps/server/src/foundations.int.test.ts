import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { setupInventory } from '@erp4/inventory';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { setupPurchasing } from '@erp4/purchasing';
import { setupSales } from '@erp4/sales';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
let acc: Map<string, string>;
const a = (k: string) => acc.get(k) as string;
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const send = (name: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `f-${++n}` },
    payload: { companyId: il, ...payload },
  });
const cmd = async (name: string, payload: Record<string, unknown>) => {
  const r = await send(name, payload);
  if (r.statusCode >= 300) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  return (r.json() as { result: Record<string, string> }).result;
};
const list = async <T>(entity: string) =>
  (
    await app.inject({ method: 'GET', url: `/v1/e/${entity}?companyId=${il}`, headers: headers() })
  ).json() as T[];
const bal = async (code: string) =>
  (
    (
      await app.inject({
        method: 'GET',
        url: `/v1/ledger/trial-balance?companyId=${il}&asOf=2026-12-31`,
        headers: headers(),
      })
    ).json() as { rows: { code: string; balance: string }[] }
  ).rows.find((r) => r.code === code)?.balance ?? '0.00';

beforeAll(async () => {
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  il = seed.companies.il;
  acc = await withSession(
    db.pool,
    { principalId: seed.users.owner, companyIds: [il] },
    async (c) => {
      const m = await setupCompanyLedger(c, {
        companyId: il,
        functionalCurrency: 'ILS',
        year: 2026,
      });
      const x = (k: string) => m.get(k) as string;
      await setupAr(c, il, {
        ar: x('1300'),
        arForeign: x('1310'),
        sales: x('4100'),
        outputVat: x('2200'),
      });
      await setupAp(c, il, {
        ap: x('2100'),
        apForeign: x('2110'),
        inputVat: x('1500'),
        nondeductibleVat: x('6150'),
        withholding: x('2300'),
      });
      await setupInventory(c, il, {
        inventory: x('1400'),
        adjustment: x('5150'),
        assembly: x('1450'),
      });
      await setupPurchasing(c, il, { grni: x('2150'), priceVariance: x('5150') });
      await setupSales(c, il, { cogs: x('5100') });
      return m;
    },
  );
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('module foundations', () => {
  it('CRM, HR and projects: create, link and update through generated commands', async () => {
    const cust = await cmd('ar.createCustomer', {
      code: 'C1',
      nameHe: 'לקוח',
      nameEn: 'Customer',
      currency: 'ILS',
    });
    const lead = await cmd('crm.lead.create', {
      name: 'דנה',
      company_name: 'דנה בע"מ',
      email: 'dana@example.com',
    });
    const opp = await cmd('crm.opportunity.create', {
      title: 'Q1 deal',
      customer_id: cust.id,
      lead_id: lead.id,
      amount: '25000',
    });
    await cmd('crm.opportunity.update', { id: opp.id, stage: 'won' });
    expect((await list<{ stage: string }>('crm.opportunity'))[0]?.stage).toBe('won');
    expect((await list<{ status: string }>('crm.lead'))[0]?.status).toBe('new');
    const bad = await send('crm.opportunity.create', { title: 'x', stage: 'maybe' });
    expect(bad.statusCode).toBe(400);
    const dep = await cmd('hr.department.create', { name: 'מכירות' });
    const emp = await cmd('hr.employee.create', {
      full_name: 'יוסי כהן',
      department_id: dep.id,
      start_date: '2026-01-01',
    });
    const proj = await cmd('proj.project.create', { name: 'הטמעה', customer_id: cust.id });
    await cmd('proj.time_entry.create', {
      project_id: proj.id,
      employee_id: emp.id,
      work_date: '2026-03-01',
      hours: '7.5',
    });
    expect((await list<{ hours: string }>('proj.time_entry'))[0]?.hours).toBe('7.500000');
  });

  it('fixed assets: monthly straight-line depreciation posts to the ledger, in order, once', async () => {
    const cat = await cmd('fa.category.create', {
      name: 'מחשבים',
      useful_life_months: '12',
      asset_account_id: a('1400'),
      accumulated_account_id: a('2150'),
      expense_account_id: a('5150'),
    });
    await cmd('fa.asset.create', {
      name: 'שרת',
      category_id: cat.id,
      acquired_on: '2026-01-15',
      cost: '12000',
    });
    const feb = await cmd('fa.runDepreciation', { period: '2026-02' });
    expect(feb).toMatchObject({ assets: 1, total: '1000' });
    // Skipping a month does not block the company: the asset is reported as behind.
    const apr = (await cmd('fa.runDepreciation', { period: '2026-04' })) as unknown as {
      behind: { runFirst: string }[];
    };
    expect(apr.behind.map((x) => x.runFirst)).toContain('2026-03');
    await cmd('fa.runDepreciation', { period: '2026-03' });
    const again = await cmd('fa.runDepreciation', { period: '2026-03' });
    expect(again).toMatchObject({ replayed: true, total: '1000' });
  });

  it('manufacturing: completing a work order assembles from the BOM; a finished order is locked', async () => {
    const part = await cmd('inv.createItem', { sku: 'P1', nameHe: 'חלק', nameEn: 'Part' });
    const kit = await cmd('inv.createItem', {
      sku: 'K1',
      nameHe: 'מוצר',
      nameEn: 'Product',
      kind: 'kit',
    });
    const wh = await cmd('inv.createWarehouse', {
      code: 'W1',
      nameHe: 'מחסן',
      nameEn: 'Warehouse',
    });
    await cmd('inv.adjust', {
      itemId: part.id,
      warehouseId: wh.id,
      qty: '10',
      direction: 'in',
      unitCost: '5',
      date: '2026-04-01',
      reason: 'open',
    });
    await cmd('inv.setBom', { kitItemId: kit.id, components: [{ itemId: part.id, qtyPer: '2' }] });
    const wo = await cmd('mfg.work_order.create', {
      item_id: kit.id,
      warehouse_id: wh.id,
      qty: '3',
    });
    const done = await cmd('mfg.completeWorkOrder', { workOrderId: wo.id, date: '2026-04-02' });
    expect(done.value).toBe('30');
    expect((await list<{ status: string }>('mfg.work_order'))[0]?.status).toBe('done');
    expect((await send('mfg.work_order.update', { id: wo.id, qty: '5' })).statusCode).toBe(422);
  });

  it('import files: costs apply as landed cost to the PO receipts; later costs are refused', async () => {
    const v = await cmd('ap.createVendor', {
      code: 'V1',
      nameHe: 'ספק',
      nameEn: 'Vendor',
      currency: 'ILS',
      withholdingStatus: 'exempt',
    });
    const item = await cmd('inv.createItem', { sku: 'IMP', nameHe: 'מיובא', nameEn: 'Imported' });
    const wh = (
      (
        await app.inject({
          method: 'GET',
          url: `/v1/inv/warehouses?companyId=${il}`,
          headers: headers(),
        })
      ).json() as { id: string }[]
    )[0]?.id;
    const po = await cmd('purch.createPO', {
      vendorId: v.id,
      poDate: '2026-05-01',
      currency: 'ILS',
      lines: [{ itemId: item.id, warehouseId: wh, qty: '10', unitPrice: '100' }],
    });
    const lines = (
      await app.inject({
        method: 'GET',
        url: `/v1/purch/orders?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { line_id: string; po_id: string }[];
    await cmd('purch.receiveGoods', {
      poId: po.id,
      receiptDate: '2026-05-05',
      lines: [{ poLineId: lines.find((l) => l.po_id === po.id)?.line_id, qty: '10' }],
    });
    const file = await cmd('imp.import_file.create', {
      file_no: 'IMP-001',
      vendor_id: v.id,
      po_id: po.id,
      container_no: 'MSCU1234567',
    });
    await cmd('imp.cost.create', { import_file_id: file.id, kind: 'freight', amount: '300' });
    await cmd('imp.cost.create', { import_file_id: file.id, kind: 'customs', amount: '200' });
    const lc = await cmd('imp.applyCosts', {
      importFileId: file.id,
      costDate: '2026-05-06',
      clearingAccountId: a('2150'),
    });
    expect(lc).toMatchObject({ toInventory: '500', toCogs: '0' });
    expect(
      (await send('imp.cost.create', { import_file_id: file.id, amount: '50' })).statusCode,
    ).toBe(422);
    const val = (
      await app.inject({
        method: 'GET',
        url: `/v1/inv/valuation?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { difference: string };
    expect(val.difference).toBe('0.00');
  });

  it('every module is in the page list; integrations and automations are not built in (Engini)', async () => {
    const pages = (
      await app.inject({ method: 'GET', url: '/v1/ui/modules', headers: headers() })
    ).json() as { modules: { key: string }[] };
    expect(pages.modules.map((m) => m.key)).toEqual([
      'imp',
      'mfg',
      'crm',
      'hr',
      'proj',
      'fa',
      'proc',
      'apinv',
      'exp',
      'spend',
    ]);
    // Integrations and automations run only through Engini: no rule, flow or webhook commands.
    for (const name of ['auto.rule.create', 'auto.runRule', 'auto.saveFlow', 'intg.saveWebhook'])
      expect((await send(name, {})).statusCode).toBe(404);
    expect(await bal('5150')).not.toBe('0.00');
  });

  it('review fixes: depreciation catches up late assets and ends exactly; bad values are 422', async () => {
    const cat = await cmd('fa.category.create', {
      name: 'רכב',
      useful_life_months: '3',
      asset_account_id: a('1400'),
      accumulated_account_id: a('2150'),
      expense_account_id: a('5150'),
    });
    await cmd('fa.asset.create', {
      name: 'מכונה',
      category_id: cat.id,
      acquired_on: '2026-06-10',
      cost: '1000',
    });
    const jul = await cmd('fa.runDepreciation', { period: '2026-07' });
    expect(jul.total).toBe('333.33');
    // An asset entered late (acquired in June) is reported, not a block.
    await cmd('fa.asset.create', {
      name: 'מאוחר',
      category_id: cat.id,
      acquired_on: '2026-06-20',
      cost: '300',
    });
    const aug = (await cmd('fa.runDepreciation', { period: '2026-08' })) as unknown as {
      behind: unknown[];
      total: string;
    };
    expect((aug.behind as { runFirst: string }[]).map((x) => x.runFirst)).toContain('2026-07');
    const julAgain = await cmd('fa.runDepreciation', { period: '2026-07' });
    expect(julAgain.total).toBe('100');
    await cmd('fa.runDepreciation', { period: '2026-08' });
    await cmd('fa.runDepreciation', { period: '2026-09' });
    const dep = (
      await app.inject({
        method: 'GET',
        url: `/v1/fa/depreciation?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { amount: string; period: string }[];
    const sums = dep.reduce(
      (m, d) => m.set(d.period, (m.get(d.period) ?? 0) + Number(d.amount)),
      new Map<string, number>(),
    );
    expect(sums.get('2026-09')).toBeCloseTo(333.34 + 100, 2);
    expect(
      (
        await send('fa.asset.create', {
          name: 'x',
          category_id: cat.id,
          acquired_on: '2026-06-10',
          cost: '-5',
        })
      ).statusCode,
    ).toBe(422);
  });
});

describe('screens: added columns, child screens, layouts', () => {
  it('a company adds a typed column; values are validated and stored; child rows filter by parent', async () => {
    const col = await cmd('ui.addField', {
      entity: 'crm.lead',
      type: 'status',
      label: { he: 'חום', en: 'Heat' },
      options: [
        { value: 'cold', label: { he: 'קר', en: 'Cold' } },
        { value: 'hot', label: { he: 'חם', en: 'Hot' }, color: 'red' },
      ],
    });
    const key = col['key'] as string;
    expect(key).toMatch(/^c_heat_/);
    const lead = await cmd('crm.lead.create', { name: 'Big deal', custom: { [key]: 'hot' } });
    const bad = await send('crm.lead.create', { name: 'x', custom: { [key]: 'lukewarm' } });
    expect(bad.statusCode).toBe(422);
    const unknown = await send('crm.lead.create', { name: 'x', custom: { c_nope_1: 'a' } });
    expect(unknown.statusCode).toBe(422);
    await cmd('crm.lead.update', { id: lead['id'], custom: { [key]: 'cold' } });
    const leads = await list<{ id: string; custom: Record<string, unknown> }>('crm.lead');
    expect(leads.find((l) => l.id === lead['id'])?.custom[key]).toBe('cold');
    // A child screen: opportunities of this lead only.
    await cmd('crm.opportunity.create', { title: 'Opp A', lead_id: lead['id'] });
    await cmd('crm.opportunity.create', { title: 'Opp B' });
    const kids = (
      await app.inject({
        method: 'GET',
        url: `/v1/e/crm.opportunity?companyId=${il}&parentField=lead_id&parentId=${lead['id']}`,
        headers: headers(),
      })
    ).json() as { title: string }[];
    expect(kids.map((k) => k.title)).toEqual(['Opp A']);
    await cmd('ui.setLayout', { view: 'crm.lead', layout: 'kanban', groupBy: 'status' });
    const views = (
      await app.inject({ method: 'GET', url: `/v1/ui/views?companyId=${il}`, headers: headers() })
    ).json() as { view: string; layout: string; group_by: string }[];
    expect(views.find((v) => v.view === 'crm.lead')).toMatchObject({
      layout: 'kanban',
      group_by: 'status',
    });
  });
});
