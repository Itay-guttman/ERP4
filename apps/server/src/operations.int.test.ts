import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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
const headers = () => ({
  'x-erp4-user': seed.users.owner,
  'x-erp4-companies': il,
  'x-erp4-csrf': '1',
});
let n = 0;
const cmd = async (name: string, payload: Record<string, unknown>) => {
  const r = await app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `k-${++n}` },
    payload: { companyId: il, ...payload },
  });
  if (r.statusCode >= 300) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  return (r.json() as { result: Record<string, string> }).result;
};
const get = async <T>(path: string) =>
  (
    await app.inject({ method: 'GET', url: `${path}?companyId=${il}`, headers: headers() })
  ).json() as T;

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
    await setupAp(c, il, {
      ap: a('2100'),
      apForeign: a('2110'),
      inputVat: a('1500'),
      nondeductibleVat: a('6150'),
      withholding: a('2300'),
    });
    await setupInventory(c, il, {
      inventory: a('1400'),
      adjustment: a('5150'),
      assembly: a('1450'),
    });
    await setupPurchasing(c, il, { grni: a('2150'), priceVariance: a('5150') });
    await setupSales(c, il, { cogs: a('5100') });
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('operations API (inventory, purchasing, sales orders)', () => {
  it('buys, assembles, sells and invoices through commands; reads show open quantities', async () => {
    const part = await cmd('inv.createItem', { sku: 'P1', nameHe: 'חלק', nameEn: 'Part' });
    const kit = await cmd('inv.createItem', {
      sku: 'K1',
      nameHe: 'ערכה',
      nameEn: 'Kit',
      kind: 'kit',
    });
    const wh = await cmd('inv.createWarehouse', { code: 'MAIN', nameHe: 'ראשי', nameEn: 'Main' });
    const vendor = await cmd('ap.createVendor', {
      code: 'V1',
      nameHe: 'ספק',
      nameEn: 'Vendor',
      currency: 'ILS',
      withholdingStatus: 'exempt',
    });
    const po = await cmd('purch.createPO', {
      vendorId: vendor.id,
      poDate: '2026-10-01',
      currency: 'ILS',
      lines: [{ itemId: part.id, warehouseId: wh.id, qty: '10', unitPrice: '20' }],
    });
    const orders = await get<{ line_id: string; received: string }[]>('/v1/purch/orders');
    const poLine = orders[0]?.line_id as string;
    await cmd('purch.receiveGoods', {
      poId: po.id,
      receiptDate: '2026-10-02',
      lines: [{ poLineId: poLine, qty: '10' }],
    });
    expect(Number((await get<{ received: string }[]>('/v1/purch/orders'))[0]?.received)).toBe(10);
    await cmd('inv.setBom', { kitItemId: kit.id, components: [{ itemId: part.id, qtyPer: '2' }] });
    const asm = await cmd('inv.assemble', {
      kitItemId: kit.id,
      warehouseId: wh.id,
      qty: '3',
      date: '2026-10-03',
    });
    expect(asm.value).toBe('120');
    const customer = await cmd('ar.createCustomer', {
      code: 'C1',
      nameHe: 'לקוח',
      nameEn: 'Customer',
      currency: 'ILS',
    });
    const so = await cmd('sales.createSO', {
      customerId: customer.id,
      soDate: '2026-10-04',
      lines: [{ itemId: kit.id, warehouseId: wh.id, qty: '2', unitPrice: '100' }],
    });
    const soLine = (await get<{ line_id: string }[]>('/v1/sales/orders'))[0]?.line_id as string;
    await cmd('sales.deliver', {
      soId: so.id,
      deliveryDate: '2026-10-05',
      lines: [{ soLineId: soLine, qty: '2' }],
    });
    await cmd('sales.invoiceDeliveries', {
      issueDate: '2026-10-05',
      lines: [{ soLineId: soLine, qty: '2' }],
    });
    const so2 = (await get<{ delivered: string; invoiced: string }[]>('/v1/sales/orders'))[0];
    expect(Number(so2?.delivered)).toBe(2);
    expect(Number(so2?.invoiced)).toBe(2);
    const val = await get<{ difference: string; total: string }>('/v1/inv/valuation');
    // 4 parts at 20 + 1 kit at 40
    expect(val).toMatchObject({ difference: '0.00', total: '120.00' });
    expect((await get<unknown[]>('/v1/inv/assemblies')).length).toBe(1);
  });
});

describe('agent governance (G6): approval tasks and undo', () => {
  const token = async (name: string, writeMode: 'direct' | 'approval') =>
    (
      await app.inject({
        method: 'POST',
        url: '/v1/agents/tokens',
        headers: headers(),
        payload: { name, companyIds: [il], write: true, writeMode },
      })
    ).json() as { token: string };
  const asAgent = (t: string, name: string, payload: Record<string, unknown>, key: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/commands/${name}`,
      headers: { authorization: `Bearer ${t}`, 'idempotency-key': key },
      payload: { companyId: il, ...payload },
    });

  it('an agent drafts a sales order (audited as the agent), and a person undoes it', async () => {
    const item = await cmd('inv.createItem', { sku: 'G1', nameHe: 'פריט', nameEn: 'Item' });
    const wh = await cmd('inv.createWarehouse', { code: 'GW', nameHe: 'מחסן', nameEn: 'WH' });
    const customer = await cmd('ar.createCustomer', {
      code: 'GC',
      nameHe: 'לקוח',
      nameEn: 'Customer',
      currency: 'ILS',
    });
    const so = {
      customerId: customer.id,
      soDate: '2026-10-10',
      lines: [{ itemId: item.id, warehouseId: wh.id, qty: '1', unitPrice: '50' }],
    };
    const direct = await token('drafting agent', 'direct');
    const r = await asAgent(direct.token, 'sales.createSO', so, 'agent-so-1');
    expect(r.statusCode).toBe(201);
    const soId = (r.json() as { result: { id: string } }).result.id;
    const audit = await db.adminPool.query<{ principal_type: string }>(
      "select principal_type from audit.command_log where record_id = $1 and entity = 'sales.so' limit 1",
      [soId],
    );
    expect(audit.rows[0]?.principal_type).toBe('agent');
    const actions =
      await get<{ id: string; command: string; can_undo: boolean }[]>('/v1/agents/actions');
    const act = actions.find((x) => x.command === 'sales.createSO');
    expect(act?.can_undo).toBe(true);
    const undo = await app.inject({
      method: 'POST',
      url: `/v1/agents/actions/${act?.id}/undo`,
      headers: headers(),
    });
    expect(undo.json()).toMatchObject({ status: 'undone' });
    const row = await db.adminPool.query<{ cancelled_at: Date | null }>(
      'select cancelled_at from sales.so where id = $1',
      [soId],
    );
    expect(row.rows[0]?.cancelled_at).not.toBeNull();
    const again = await app.inject({
      method: 'POST',
      url: `/v1/agents/actions/${act?.id}/undo`,
      headers: headers(),
    });
    expect(again.statusCode).toBe(409);
    // The agent cannot undo or approve anything itself.
    const self = await app.inject({
      method: 'POST',
      url: `/v1/agents/actions/${act?.id}/undo`,
      headers: { authorization: `Bearer ${direct.token}` },
    });
    expect(self.statusCode).toBe(403);

    // An agent without approval rights only requests; a person approves and it runs.
    const needs = await token('junior agent', 'approval');
    const req = await asAgent(needs.token, 'sales.createSO', so, 'agent-so-2');
    const task = (req.json() as { result: { approvalTask: string; status: string } }).result;
    expect(task.status).toBe('pending');
    const before = await db.adminPool.query(
      'select count(*)::int as n from sales.so where company_id = $1',
      [il],
    );
    const decided = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${task.approvalTask}/approve`,
      headers: headers(),
    });
    expect(decided.json()).toMatchObject({ status: 'approved' });
    const after = await db.adminPool.query(
      'select count(*)::int as n from sales.so where company_id = $1',
      [il],
    );
    expect(after.rows[0]?.n).toBe((before.rows[0]?.n as number) + 1);
    const twice = await app.inject({
      method: 'POST',
      url: `/v1/approvals/${task.approvalTask}/approve`,
      headers: headers(),
    });
    expect(twice.statusCode).toBe(409);
  });
});

describe('document forms (Priority-style screens)', () => {
  const f = async <T>(name: string, q = '') =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/f/${name}?companyId=${il}${q}`,
        headers: headers(),
      })
    ).json() as T;

  it('orders open their lines; one click delivers and invoices; customers open their orders', async () => {
    const item = await cmd('inv.createItem', { sku: 'F1', nameHe: 'פריט', nameEn: 'Item' });
    const wh = await cmd('inv.createWarehouse', { code: 'FW', nameHe: 'מחסן', nameEn: 'WH' });
    await cmd('inv.adjust', {
      itemId: item.id,
      warehouseId: wh.id,
      direction: 'in',
      qty: '10',
      unitCost: '5',
      date: '2026-10-01',
      reason: 'opening count',
    });
    const customer = await cmd('ar.createCustomer', {
      code: 'FC',
      nameHe: 'לקוח טפסים',
      nameEn: 'Forms customer',
      currency: 'ILS',
    });
    await cmd('ar.updateCustomer', { id: customer.id, nameHe: 'לקוח מעודכן', termsDays: 60 });
    const so = await cmd('sales.createSO', {
      customerId: customer.id,
      soDate: '2026-10-02',
      lines: [{ itemId: item.id, warehouseId: wh.id, qty: '3', unitPrice: '20' }],
    });
    const orders = await f<{ id: string; status: string; total: string }[]>(
      'sales.so',
      `&parentField=customer_id&parentId=${customer.id}`,
    );
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ status: 'open', total: '60.00' });
    const lines = await f<{ qty: string }[]>(
      'sales.so_line',
      `&parentField=so_id&parentId=${so.id}`,
    );
    expect(lines.map((l) => Number(l.qty))).toEqual([3]);
    await cmd('sales.deliverOpen', { soId: so.id, deliveryDate: '2026-10-03' });
    expect(
      (await f<{ id: string; status: string }[]>('sales.so')).find((o) => o.id === so.id)?.status,
    ).toBe('delivered');
    await cmd('sales.invoiceOpen', { soId: so.id, issueDate: '2026-10-04' });
    expect(
      (await f<{ id: string; status: string }[]>('sales.so')).find((o) => o.id === so.id)?.status,
    ).toBe('invoiced');
    const invoices = await f<{ pay_status: string }[]>(
      'ar.invoice',
      `&parentField=customer_id&parentId=${customer.id}`,
    );
    expect(invoices[0]?.pay_status).toBe('open');
    const customers = await f<{ id: string; name_he: string; balance: string }[]>('ar.customer');
    const c = customers.find((x) => x.id === customer.id);
    expect(c?.name_he).toBe('לקוח מעודכן');
    expect(Number(c?.balance)).toBeGreaterThan(0);
    // An added column on a core screen.
    const col = await cmd('ui.addField', {
      entity: 'ar.customer',
      type: 'text',
      label: { he: 'איש קשר', en: 'Contact' },
    });
    await cmd('form.setCustom', {
      form: 'ar.customer',
      id: customer.id,
      custom: { [col.key as string]: 'Dana' },
    });
    const again = await f<{ id: string; custom: Record<string, string> }[]>('ar.customer');
    expect(again.find((x) => x.id === customer.id)?.custom[col.key as string]).toBe('Dana');
    const bad = await app.inject({
      method: 'GET',
      url: `/v1/f/sales.so?companyId=${il}&parentField=nope&parentId=${customer.id}`,
      headers: headers(),
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('printing', () => {
  it('prints a tax invoice: first the original, then copies; other companies cannot print it', async () => {
    const customer = await cmd('ar.createCustomer', {
      code: 'PR1',
      nameHe: 'לקוח הדפסה',
      nameEn: 'Print customer',
      currency: 'ILS',
      vatId: '514123456',
    });
    const inv = await cmd('ar.issueInvoice', {
      customerId: customer.id,
      issueDate: '2026-10-05',
      currency: 'ILS',
      lines: [{ description: 'שירות', quantity: '1', unitPrice: '100', taxCode: 'VAT' }],
    });
    const id = (inv as { invoiceId?: string; id?: string }).invoiceId ?? inv.id;
    const print = () =>
      app.inject({
        method: 'GET',
        url: `/v1/print/ar.invoice/${id}?companyId=${il}`,
        headers: headers(),
      });
    const first = await print();
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain('חשבונית מס');
    expect(first.body).toContain('מקור');
    expect(first.body).toContain('לקוח הדפסה');
    expect((await print()).body).toContain('העתק');
    const other = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice/${id}?companyId=${seed.companies.us}`,
      headers: {
        'x-erp4-user': seed.users.owner,
        'x-erp4-companies': seed.companies.us,
        'x-erp4-csrf': '1',
      },
    });
    expect(other.statusCode).toBe(404);
  });
});

describe('screens review fixes', () => {
  it('a reprint keeps the customer as invoiced; search runs on the server; certificates need rate and date; approval tokens cannot write table rows', async () => {
    const customer = await cmd('ar.createCustomer', {
      code: 'RV1',
      nameHe: 'שם ישן',
      nameEn: 'Old name',
      currency: 'ILS',
      vatId: '514123456',
      creditLimit: '50000',
    });
    const inv = await cmd('ar.issueInvoice', {
      customerId: customer.id,
      issueDate: '2026-10-06',
      currency: 'ILS',
      lines: [{ description: 'x', quantity: '1', unitPrice: '10', taxCode: 'VAT' }],
    });
    await cmd('ar.updateCustomer', { id: customer.id, nameHe: 'שם חדש' });
    const id = (inv as { invoiceId?: string }).invoiceId ?? inv.id;
    const printed = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice/${id}?companyId=${il}`,
      headers: headers(),
    });
    expect(printed.body).toContain('שם ישן');
    expect(printed.body).not.toContain('שם חדש');
    const found = (
      await app.inject({
        method: 'GET',
        url: `/v1/f/ar.customer?companyId=${il}&q=${encodeURIComponent('חדש')}`,
        headers: headers(),
      })
    ).json() as { code: string; credit_limit: string }[];
    expect(found.map((c) => c.code)).toEqual(['RV1']);
    expect(found[0]?.credit_limit).toBe('50000.00');
    const vendor = await cmd('ap.createVendor', {
      code: 'RVV',
      nameHe: 'ספק',
      nameEn: 'Vendor',
      currency: 'ILS',
      withholdingStatus: 'subject',
    });
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/commands/ap.updateVendor',
      headers: { ...headers(), 'idempotency-key': 'rv-cert-1' },
      payload: { companyId: il, id: vendor.id, withholdingStatus: 'certificate' },
    });
    expect(bad.statusCode).toBe(422);
    await cmd('ap.updateVendor', {
      id: vendor.id,
      withholdingStatus: 'certificate',
      withholdingRate: '5',
      withholdingValidUntil: '2027-12-31',
    });
    const tok = (
      await app.inject({
        method: 'POST',
        url: '/v1/agents/tokens',
        headers: headers(),
        payload: { name: 'junior', companyIds: [il], write: true, writeMode: 'approval' },
      })
    ).json() as { token: string };
    const direct = await app.inject({
      method: 'POST',
      url: '/v1/data/anything',
      headers: { authorization: `Bearer ${tok.token}`, 'idempotency-key': 'rv-data-1' },
      payload: { companyId: il, values: {} },
    });
    expect(direct.statusCode).toBe(403);
  });
});

describe('items: standalone and kits', () => {
  it('a kit gets components one at a time; the item screen opens its bill of materials', async () => {
    const kit = await cmd('inv.createItem', {
      sku: 'K-BOM',
      nameHe: 'ערכה',
      nameEn: 'Kit',
      kind: 'kit',
    });
    const a = await cmd('inv.createItem', { sku: 'C-A', nameHe: 'רכיב א', nameEn: 'Part A' });
    const b = await cmd('inv.createItem', { sku: 'C-B', nameHe: 'רכיב ב', nameEn: 'Part B' });
    await cmd('inv.addComponent', { kitItemId: kit.id, componentItemId: a.id, qtyPer: '2' });
    await cmd('inv.addComponent', { kitItemId: kit.id, componentItemId: b.id, qtyPer: '1' });
    await cmd('inv.addComponent', { kitItemId: kit.id, componentItemId: a.id, qtyPer: '3' });
    const bom = (
      await app.inject({
        method: 'GET',
        url: `/v1/f/inv.bom_line?companyId=${il}&parentField=kit_item_id&parentId=${kit.id}`,
        headers: headers(),
      })
    ).json() as { component_item_id: string; qty_per: string }[];
    expect(
      bom.map((x) => [x.component_item_id === a.id ? 'A' : 'B', Number(x.qty_per)]).sort(),
    ).toEqual([
      ['A', 3],
      ['B', 1],
    ]);
    // A stock item cannot get components.
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/commands/inv.addComponent',
      headers: { ...headers(), 'idempotency-key': 'bom-bad-1' },
      payload: { companyId: il, kitItemId: a.id, componentItemId: b.id, qtyPer: '1' },
    });
    expect(bad.statusCode).toBe(422);
  });
});

describe('service contracts and subscriptions', () => {
  it('bills fixed fees and seats in advance and usage beyond the included credits in arrears, once per period', async () => {
    const customer = await cmd('ar.createCustomer', {
      code: 'SAAS1',
      nameHe: 'לקוח SaaS',
      nameEn: 'SaaS customer',
      currency: 'ILS',
    });
    const k = await cmd('sub.createContract', {
      customerId: customer.id,
      name: 'Pro plan',
      startDate: '2026-01-01',
      period: 'monthly',
      lines: [
        { kind: 'fixed', description: 'Support', unitPrice: '500' },
        { kind: 'per_seat', description: 'Users', unitPrice: '50', quantity: '10' },
        {
          kind: 'usage',
          description: 'API credits',
          unitPrice: '0',
          includedUnits: '1000',
          overagePrice: '0.1',
        },
      ],
    });
    const lines = (
      await app.inject({
        method: 'GET',
        url: `/v1/f/sub.contract_line?companyId=${il}&parentField=contract_id&parentId=${k.id}`,
        headers: headers(),
      })
    ).json() as { id: string; kind: string }[];
    const seat = lines.find((l) => l.kind === 'per_seat')?.id as string;
    const usage = lines.find((l) => l.kind === 'usage')?.id as string;
    const jan = (await cmd('sub.billContract', {
      contractId: k.id,
      asOf: '2026-01-01',
    })) as unknown as {
      billed: boolean;
      total: string;
    };
    expect(jan.billed).toBe(true);
    expect(Number(jan.total)).toBe(1180); // (500 + 10×50) + 18% VAT
    const twice = await app.inject({
      method: 'POST',
      url: '/v1/commands/sub.billContract',
      headers: { ...headers(), 'idempotency-key': 'sub-twice-1' },
      payload: { companyId: il, contractId: k.id, asOf: '2026-01-15' },
    });
    expect(twice.statusCode).toBe(422);
    await cmd('sub.recordUsage', {
      lineId: usage,
      date: '2026-01-20',
      quantity: '1500',
      reference: 'jan-batch-1',
    });
    const dup = (await cmd('sub.recordUsage', {
      lineId: usage,
      date: '2026-01-20',
      quantity: '1500',
      reference: 'jan-batch-1',
    })) as unknown as { duplicate: boolean };
    expect(dup.duplicate).toBe(true);
    await cmd('sub.setQuantity', { id: seat, quantity: '12' });
    const feb = (await cmd('sub.billContract', {
      contractId: k.id,
      asOf: '2026-02-01',
    })) as unknown as {
      total: string;
      invoiceId: string;
    };
    // 500 + 12×50 + (1500 − 1000)×0.1 = 1,150, plus VAT = 1,357
    expect(Number(feb.total)).toBe(1357);
    // The usage line is written in the company's language: Hebrew for an Israeli company.
    const usageLine = await db.adminPool.query<{ description: string }>(
      "select description from ar.invoice_line where invoice_id = $1 and description like 'API credits:%'",
      [feb.invoiceId],
    );
    expect(usageLine.rows.map((r) => r.description)).toEqual([
      'API credits: 1500 יחידות, 1000 כלולות',
    ]);
    const runs = (
      await app.inject({
        method: 'GET',
        url: `/v1/f/sub.bill_run?companyId=${il}&parentField=contract_id&parentId=${k.id}`,
        headers: headers(),
      })
    ).json() as unknown[];
    expect(runs).toHaveLength(2);
  });

  it('keeps month ends, skips paused periods, bills the last usage once after the end, never in the future', async () => {
    const customer = await cmd('ar.createCustomer', {
      code: 'SAAS2',
      nameHe: 'לקוח 2',
      nameEn: 'Customer 2',
      currency: 'ILS',
    });
    const k = await cmd('sub.createContract', {
      customerId: customer.id,
      name: 'Month ends',
      startDate: '2026-01-31',
      endDate: '2026-04-29',
      period: 'monthly',
      lines: [
        { kind: 'fixed', description: 'Fee', unitPrice: '100' },
        {
          kind: 'usage',
          description: 'Credits',
          unitPrice: '0',
          includedUnits: '0',
          overagePrice: '1',
        },
      ],
    });
    const usage = (
      (
        await app.inject({
          method: 'GET',
          url: `/v1/f/sub.contract_line?companyId=${il}&parentField=contract_id&parentId=${k.id}`,
          headers: headers(),
        })
      ).json() as { id: string; kind: string }[]
    ).find((l) => l.kind === 'usage')?.id as string;
    const bill = (asOf: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/commands/sub.billContract',
        headers: { ...headers(), 'idempotency-key': `me-${asOf}-${Math.random()}` },
        payload: { companyId: il, contractId: k.id, asOf },
      });
    const starts: string[] = [];
    for (const d of ['2026-01-31', '2026-02-28', '2026-03-31']) {
      const r = await bill(d);
      expect(r.statusCode).toBe(201);
      starts.push((r.json() as { result: { periodStart: string } }).result.periodStart);
    }
    expect(starts).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    await cmd('sub.recordUsage', {
      lineId: usage,
      date: '2026-04-20',
      quantity: '7',
      reference: 'apr',
    });
    // The period after the end bills only the last usage, once.
    const closing = await bill('2026-05-01');
    expect(closing.statusCode).toBe(201);
    expect(Number((closing.json() as { result: { total: string } }).result.total)).toBeCloseTo(
      8.26,
    );
    expect((await bill('2026-05-02')).statusCode).toBe(422);
    // Never dated in the future.
    const k2 = await cmd('sub.createContract', {
      customerId: customer.id,
      name: 'Paused',
      startDate: '2026-01-01',
      period: 'monthly',
      lines: [{ kind: 'fixed', description: 'Fee', unitPrice: '100' }],
    });
    const future = await app.inject({
      method: 'POST',
      url: '/v1/commands/sub.billContract',
      headers: { ...headers(), 'idempotency-key': 'future-1' },
      payload: { companyId: il, contractId: k2.id, asOf: '2099-01-01' },
    });
    expect(future.statusCode).toBe(422);
    // Paused from January; resuming skips every period that ended while paused.
    await cmd('sub.setPaused', { contractId: k2.id, paused: true });
    await cmd('sub.setPaused', { contractId: k2.id, paused: false });
    const due = (await cmd('sub.billDue', { asOf: '2026-03-01' })) as unknown as {
      results: { contractId: string }[];
    };
    expect(due.results.map((r) => r.contractId)).not.toContain(k2.id);
  });
});

describe('integrations: signed delivery to Engini', () => {
  it('delivers signed changes to an Engini automation webhook and retries failures', async () => {
    const { createHmac } = await import('node:crypto');
    const { integrationTick, setIntegrationFetch } = await import('./integrations.ts');
    process.env['ERP4_ALLOW_LOCAL_WEBHOOKS'] = '1';
    process.env['ERP4_SECRET_KEY'] ??= 'test-only-secret-key-1234';
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    let fail = true;
    setIntegrationFetch(async (url, init) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      if (fail) {
        fail = false;
        return { status: 500, text: async () => '' };
      }
      return { status: 200, text: async () => 'ok' };
    });
    try {
      // Engini automations create their webhook (engini.ts); here it is inserted the same way.
      const { seal } = await import('@erp4/kernel');
      const hook = { secret: 'engini-test-signing-secret' };
      await db.adminPool.query(
        `insert into intg.webhook (company_id, name, provider, url, scopes, secret_sealed, created_by, since_seq)
         values ($1, 'Engini', 'engini', 'https://hooks.engini.example/erp4', $2, $3, $4,
                 (select coalesce(max(seq), 0) from audit.command_log where company_id = $1))`,
        [il, ['ar.customer'], seal(hook.secret), seed.users.owner],
      );
      await cmd('ar.createCustomer', {
        code: 'WH1',
        nameHe: 'וובהוק',
        nameEn: 'Hook',
        currency: 'ILS',
        phone: '050-1234567',
      });
      await cmd('inv.createItem', { sku: 'WH-I', nameHe: 'x', nameEn: 'x' }); // not in scope
      await integrationTick({ runtime: db.pool });
      const first = calls.filter((c) => c.url.includes('engini'));
      expect(first).toHaveLength(1); // the first attempt failed with 500
      await db.adminPool.query("update intg.delivery set next_at = now() where status = 'pending'");
      await integrationTick({ runtime: db.pool });
      const sent = calls.filter((c) => c.url.includes('engini'));
      expect(sent).toHaveLength(2);
      const last = sent[1] as { headers: Record<string, string>; body: string };
      expect(JSON.parse(last.body)).toMatchObject({
        event: 'ar.createCustomer',
        entity: 'ar.customer',
      });
      expect(last.headers['x-erp4-signature']).toBe(
        `sha256=${createHmac('sha256', hook.secret).update(last.body).digest('hex')}`,
      );

      const { redact } = await import('./integrations.ts');
      expect(
        redact({ name: 'x', id_number: '123', bank_account_no: '9', lines: [{ salary: 1 }] }),
      ).toEqual({
        name: 'x',
        id_number: '(hidden)',
        bank_account_no: '(hidden)',
        lines: [{ salary: '(hidden)' }],
      });
    } finally {
      delete process.env['ERP4_ALLOW_LOCAL_WEBHOOKS'];
    }
  });
});

describe('documents, columns and drafted automations', () => {
  it('prints every document type with the company look; legal ones are original then copy', async () => {
    const { DOCUMENTS } = await import('./documents.ts');
    const logo = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
    await cmd('doc.saveProfile', {
      logo,
      address: 'הברזל 30, תל אביב',
      accent: '#15803d',
      bankDetails: 'בנק 12',
    });
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/commands/doc.saveProfile',
      headers: { ...headers(), 'idempotency-key': `k-${++n}` },
      payload: { companyId: il, logo: 'javascript:alert(1)' },
    });
    expect(bad.statusCode).toBe(400);
    let printed = 0;
    for (const d of DOCUMENTS) {
      const rows = await get<{ id: string }[]>(`/v1/f/${d.form}`);
      const first = rows[0];
      if (!first) continue;
      const r = await app.inject({
        method: 'GET',
        url: `/v1/print/${d.form}/${first.id}?companyId=${il}${d.variant ? `&variant=${d.variant}` : ''}`,
        headers: headers(),
      });
      expect(r.statusCode, `${d.form} ${d.variant}`).toBe(200);
      expect(r.body).toContain('הברזל 30');
      expect(r.body).toContain('--a:#15803d');
      expect(r.body).toContain(logo);
      printed++;
    }
    expect(printed).toBeGreaterThanOrEqual(6);
    // In English every document is left to right and carries no Hebrew label: the only Hebrew
    // left is data that is genuinely Hebrew (the address set above, Hebrew-only rows).
    const src = readFileSync(new URL('./documents.ts', import.meta.url), 'utf8');
    const heLabels = [...src.matchAll(/L\(\s*'([^']*[\u0590-\u05FF][^']*)'/g)]
      .map((m) => m[1] as string)
      .filter((t) => !t.includes('${'));
    expect(heLabels.length).toBeGreaterThan(50);
    let english = 0;
    for (const d of DOCUMENTS) {
      const first = (await get<{ id: string }[]>(`/v1/f/${d.form}`))[0];
      if (!first) continue;
      const r = await app.inject({
        method: 'GET',
        url: `/v1/print/${d.form}/${first.id}?companyId=${il}&lang=en${d.variant ? `&variant=${d.variant}` : ''}`,
        headers: headers(),
      });
      expect(r.statusCode, `${d.form} ${d.variant}`).toBe(200);
      expect(r.body).toContain('<html lang="en" dir="ltr">');
      expect(r.body).toContain('Produced with ERP4');
      // Everything the layout writes (headings, labels, marks, totals, notes, signatures,
      // footer, button) is English...
      const layout = [
        ...r.body.matchAll(/<(?:th|dt|h3|button)[^>]*>([^<]*)</g),
        ...r.body.matchAll(/<div class="(?:ty|k|mark|sample)">([^<]*)</g),
        ...r.body.matchAll(/<div class="(?:g )?r"><span>([^<]*)</g),
        ...r.body.matchAll(/<div class="(?:notes|sign)">(.*?)<\/div><\/div>/g),
        ...r.body.matchAll(/<footer>.*?<\/span><span>([^<]*)</g),
      ].map((m) => m[1] as string);
      expect(layout.length, d.form).toBeGreaterThan(5);
      expect(layout.join(' | '), `${d.form} ${d.variant}`).not.toMatch(/[\u0590-\u05FF]/);
      // ...and no value cell is a Hebrew label (payment method, line kind, period, status...).
      const cells = [...r.body.matchAll(/<(?:td|dd)[^>]*>([^<]*)</g)].map((m) => m[1] as string);
      for (const c of cells) expect(heLabels, `${d.form}: ${c}`).not.toContain(c.trim());
      english++;
    }
    expect(english).toBe(printed);
    const sample = await app.inject({
      method: 'GET',
      url: `/v1/documents/sample?companyId=${il}&lang=en`,
      headers: headers(),
    });
    expect(sample.statusCode).toBe(200);
    expect(sample.body).toContain('<html lang="en" dir="ltr">');
    // The sample is all English apart from the company's own (Hebrew) address and bank details.
    expect(sample.body.replace('הברזל 30, תל אביב', '').replace('בנק 12', '')).not.toMatch(
      /[\u0590-\u05FF]/,
    );
    const junk = await app.inject({
      method: 'GET',
      url: `/v1/documents/sample?companyId=${il}&lang=fr`,
      headers: headers(),
    });
    expect(junk.statusCode).toBe(400);
    const inv = (await get<{ id: string }[]>('/v1/f/ar.invoice'))[0] as { id: string };
    const again = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice/${inv.id}?companyId=${il}`,
      headers: headers(),
    });
    expect(again.body).toContain('העתק נאמן למקור');
    const againEn = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice/${inv.id}?companyId=${il}&lang=en`,
      headers: headers(),
    });
    expect(againEn.body).toContain('True copy of the original');
    const batch = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice?companyId=${il}&from=2000-01-01&to=2100-01-01`,
      headers: headers(),
    });
    expect(batch.statusCode).toBe(200);
    expect(batch.body.split('class="sheet"').length - 1).toBeGreaterThanOrEqual(1);
    expect(batch.body).toContain('<html lang="he" dir="rtl">');
    const batchEn = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice?companyId=${il}&from=2000-01-01&to=2100-01-01&lang=en`,
      headers: headers(),
    });
    expect(batchEn.statusCode).toBe(200);
    expect(batchEn.body).toContain('<html lang="en" dir="ltr">');
    expect(batchEn.body).toContain('Tax invoice');
    // Another company's document is not found through this company.
    const other = await app.inject({
      method: 'GET',
      url: `/v1/print/ar.invoice/${inv.id}?companyId=${seed.companies.us}`,
      headers: {
        'x-erp4-user': seed.users.owner,
        'x-erp4-companies': seed.companies.us,
        'x-erp4-csrf': '1',
      },
    });
    expect(other.statusCode).toBe(404);
  });

  it('remembers column order and widths; refuses junk widths', async () => {
    await cmd('ui.setColumns', {
      view: 'ar.customer',
      order: ['code', 'currency', 'name_he'],
      widths: { name_he: 240 },
    });
    const v = (
      await get<{ view: string; col_order: string[]; widths: Record<string, number> }[]>(
        '/v1/ui/views',
      )
    ).find((x) => x.view === 'ar.customer');
    expect(v?.col_order).toEqual(['code', 'currency', 'name_he']);
    expect(v?.widths).toEqual({ name_he: 240 });
    await cmd('ui.setColumns', { view: 'ar.customer', widths: {} });
    const w = (
      await get<{ view: string; col_order: string[]; widths: Record<string, number> }[]>(
        '/v1/ui/views',
      )
    ).find((x) => x.view === 'ar.customer');
    expect(w?.col_order).toEqual(['code', 'currency', 'name_he']);
    expect(w?.widths).toEqual({});
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/ui.setColumns',
      headers: { ...headers(), 'idempotency-key': `k-${++n}` },
      payload: { companyId: il, view: 'ar.customer', widths: { name_he: 99999 } },
    });
    expect(r.statusCode).toBe(400);
  });
});
