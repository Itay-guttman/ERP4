import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupAp } from '@erp4/ap';
import { setupAr } from '@erp4/ar';
import { withSession } from '@erp4/kernel';
import { setupCompanyLedger } from '@erp4/ledger';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from '../../../apps/server/src/app.ts';
import { createItaSimulator, setTransport } from './ita/transport.ts';

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let il: string;
const sim = createItaSimulator();
const headers = () => ({ 'x-erp4-user': seed.users.owner, 'x-erp4-companies': il });
let n = 0;
const send = (name: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...headers(), 'idempotency-key': `a-${++n}` },
    payload: { companyId: il, ...payload },
  });
const ok = async (name: string, payload: Record<string, unknown>) => {
  const r = await send(name, payload);
  if (r.statusCode >= 300) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  return (r.json() as { result: Record<string, unknown> }).result;
};
const invoice = async (customerId: string, net: string) =>
  (await ok('ar.issueInvoice', {
    customerId,
    issueDate: '2026-11-20',
    currency: 'ILS',
    lines: [{ description: 'Drill kit', quantity: '1', unitPrice: net, taxCode: 'VAT' }],
  })) as {
    id: string;
    docNo: number;
  };

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] = 'test-only-secret-key-1234';
  setTransport(sim);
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
  });
  app = buildApp({ runtime: db.pool, studio: db.studioPool }, { devAuth: true });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('allocation numbers (G5, against the ITA simulator)', () => {
  it('configures, connects over OAuth, and gets a number for an invoice above the threshold', async () => {
    await ok('regil.configure', {
      vatNumber: '514000003',
      softwareNumber: '514000003',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://app.erp-4.com/v1/reg-il/oauth/callback',
      enabled: true,
    });
    const settings = await db.adminPool.query<{ client_secret_sealed: string }>(
      'select client_secret_sealed from regil.settings',
    );
    expect(settings.rows[0]?.client_secret_sealed).not.toContain('secret-1');
    const start = (
      await app.inject({
        method: 'GET',
        url: `/v1/reg-il/oauth/start?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { url: string };
    const state = new URL(start.url).searchParams.get('state');
    expect(new URL(start.url).hostname).toBe('openapi.taxes.gov.il');
    const cb = await app.inject({
      method: 'GET',
      url: `/v1/reg-il/oauth/callback?code=abc&state=${state}`,
    });
    expect(cb.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/reg-il/oauth/callback?code=abc&state=${state}`,
        })
      ).statusCode,
    ).toBe(400);

    const dealer = await ok('ar.createCustomer', {
      code: 'D1',
      nameHe: 'סוחר מורשה',
      nameEn: 'Dealer',
      currency: 'ILS',
      vatId: '123456782',
    });
    const big = await invoice(dealer.id as string, '6000');
    const r = await ok('regil.requestAllocation', { invoiceId: big.id });
    expect(r).toMatchObject({ status: 'approved' });
    expect(String(r['printed'])).toHaveLength(9);
    const req = sim.calls.find((c) => c.url.endsWith('/Invoices/v2/Approval'))?.json as Record<
      string,
      unknown
    >;
    expect(req).toMatchObject({
      invoice_id: big.id,
      invoice_type: 305,
      customer_vat_number: 123456782,
      payment_amount: 6000,
      vat_amount: 1080,
    });
    const again = await ok('regil.requestAllocation', { invoiceId: big.id });
    expect(again).toMatchObject({ status: 'approved', replayed: true });
    const inv = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/invoices?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { id: string; allocation_status: string }[];
    expect(inv.find((i) => i.id === big.id)?.allocation_status).toBe('allocated');
  });

  it('skips invoices below the threshold; handles a refusal and the user’s decision', async () => {
    const dealer = await ok('ar.createCustomer', {
      code: 'D2',
      nameHe: 'סוחר ב',
      nameEn: 'Dealer B',
      currency: 'ILS',
      vatId: '123456782',
    });
    const small = await invoice(dealer.id as string, '4000');
    expect(await ok('regil.requestAllocation', { invoiceId: small.id })).toMatchObject({
      status: 'not_required',
      reason: 'below_threshold',
    });
    const refused = await invoice(dealer.id as string, '9000');
    sim.refuse.add(String(refused.docNo));
    const r = await ok('regil.requestAllocation', { invoiceId: refused.id });
    expect(r).toMatchObject({ status: 'refused', code: 460 });
    expect(r['options']).toEqual(['cancel', 'continue', 'reverse_charge', 'hearing']);
    expect(
      await ok('regil.decideRefusal', { invoiceId: refused.id, decision: 'continue' }),
    ).toMatchObject({ status: 'decided', decision: 'continue' });
    // Re-request after the decision: the ITA answers 462 (decided).
    expect(
      await ok('regil.requestAllocation', { invoiceId: refused.id, force: true }),
    ).toMatchObject({ status: 'decided' });
    const list = (
      await app.inject({
        method: 'GET',
        url: `/v1/reg-il/allocations?companyId=${il}`,
        headers: headers(),
      })
    ).json() as { status: string }[];
    expect(list.map((x) => x.status).sort()).toEqual(['approved', 'decided', 'not_required']);
  });

  it('a timeout is a retryable error, never a guessed number', async () => {
    const dealer = await ok('ar.createCustomer', {
      code: 'D3',
      nameHe: 'סוחר ג',
      nameEn: 'Dealer C',
      currency: 'ILS',
      vatId: '123456782',
    });
    const iv = await invoice(dealer.id as string, '7000');
    setTransport(async () => ({ status: 0, body: { message: 'timeout' } }));
    try {
      expect(await ok('regil.requestAllocation', { invoiceId: iv.id })).toMatchObject({
        status: 'error',
        retryable: true,
      });
    } finally {
      setTransport(sim);
    }
    expect(await ok('regil.requestAllocation', { invoiceId: iv.id })).toMatchObject({
      status: 'approved',
    });
  });

  it('never sends one invoice twice at once; a late duplicate never erases the number', async () => {
    const dealer = await ok('ar.createCustomer', {
      code: 'D9',
      nameHe: 'סוחר ט',
      nameEn: 'Dealer I',
      currency: 'ILS',
      vatId: '123456782',
    });
    const iv = await invoice(dealer.id as string, '8000');
    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    setTransport(async (req) => {
      calls++;
      await gate;
      return sim(req);
    });
    try {
      const first = ok('regil.requestAllocation', { invoiceId: iv.id });
      // Let the first request reach the transport, then ask again.
      while (calls === 0) await new Promise((r) => setTimeout(r, 10));
      expect(await ok('regil.requestAllocation', { invoiceId: iv.id })).toMatchObject({
        status: 'error',
        retryable: true,
      });
      release();
      expect(await first).toMatchObject({ status: 'approved', replayed: false });
    } finally {
      setTransport(sim);
    }
    expect(calls).toBe(1);
    expect(await ok('regil.requestAllocation', { invoiceId: iv.id })).toMatchObject({
      status: 'approved',
      replayed: true,
    });
  });

  it('a refusal decision is the user’s own: agent tokens cannot make it', async () => {
    const t = await app.inject({
      method: 'POST',
      url: '/v1/agents/tokens',
      headers: headers(),
      payload: { companyIds: [il], name: 'bot', write: true },
    });
    expect(t.statusCode).toBeLessThan(300);
    const token = (t.json() as { token: string }).token;
    const r = await app.inject({
      method: 'POST',
      url: '/v1/commands/regil.decideRefusal',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'agent-decide' },
      payload: {
        companyId: il,
        invoiceId: '00000000-0000-4000-8000-000000000000',
        decision: 'cancel',
      },
    });
    expect(r.statusCode).toBe(403);
    expect(r.body).toContain('own choice');
  });

  it('reverse charge: special number with VAT 0, credit note for the original, zero-rated invoice with the number', async () => {
    const dealer = await ok('ar.createCustomer', {
      code: 'D4',
      nameHe: 'סוחר ד',
      nameEn: 'Dealer D',
      currency: 'ILS',
      vatId: '123456782',
    });
    const iv = await invoice(dealer.id as string, '8000');
    sim.refuse.add(String(iv.docNo));
    expect(await ok('regil.requestAllocation', { invoiceId: iv.id })).toMatchObject({
      status: 'refused',
    });
    const rc = await ok('regil.decideRefusal', { invoiceId: iv.id, decision: 'reverse_charge' });
    expect(rc).toMatchObject({ status: 'decided', decision: 'reverse_charge' });
    const last = sim.calls.filter((c) => c.url.endsWith('/Invoices/v2/Approval')).pop()
      ?.json as Record<string, unknown>;
    expect(last).toMatchObject({
      invoice_id: iv.id,
      Action: 3,
      vat_amount: 0,
      payment_amount_including_vat: 8000,
    });
    const all = (
      await app.inject({
        method: 'GET',
        url: `/v1/ar/invoices?companyId=${il}`,
        headers: headers(),
      })
    ).json() as {
      id: string;
      doc_type: string;
      vat_amount: string;
      allocation_number: string | null;
    }[];
    const fresh = all.find((x) => x.id === rc['newInvoiceId']);
    expect(Number(fresh?.vat_amount)).toBe(0);
    expect(fresh?.allocation_number).toBeTruthy();
    expect(all.some((x) => x.doc_type === 'credit_note')).toBe(true);
  });

  it("checks a vendor bill's allocation number with the ITA (customer side)", async () => {
    // A vendor's invoice to us, approved at the ITA (through the simulator, as the vendor would).
    const approved = await sim({
      url: 'https://ita-api.taxes.gov.il/shaam/tsandbox/Invoices/v2/Approval',
      method: 'POST',
      headers: { authorization: 'Bearer vendor-token' },
      json: {
        invoice_id: 'vendor-inv-1',
        invoice_type: 305,
        vat_number: 514000011,
        user_name: 'v',
        invoice_reference_number: 'A-9',
        customer_vat_number: 514000003,
        invoice_date: '2026-11-15',
        payment_amount: 7000,
        vat_amount: 1260,
        payment_amount_including_vat: 8260,
      },
    });
    const number = String((approved.body as { confirmation_number: string }).confirmation_number);
    const vendor = await ok('ap.createVendor', {
      code: 'V1',
      nameHe: 'ספק',
      nameEn: 'Vendor',
      currency: 'ILS',
      vatId: '514000011',
      withholdingStatus: 'exempt',
    });
    const expense = (
      await db.adminPool.query<{ id: string }>(
        "select id from ledger.account where company_id = $1 and code = '6100'",
        [il],
      )
    ).rows[0]?.id;
    const bill = await ok('ap.recordBill', {
      vendorId: vendor.id,
      vendorInvoiceNo: 'A-9',
      billDate: '2026-11-15',
      currency: 'ILS',
      allocationNumber: number,
      lines: [{ description: 'goods', expenseAccountId: expense, amount: '7000', taxCode: 'VAT' }],
    });
    expect(await ok('regil.checkBillAllocation', { billId: bill.id })).toMatchObject({
      status: 'verified',
    });
    const wrong = await ok('ap.recordBill', {
      vendorId: vendor.id,
      vendorInvoiceNo: 'A-10',
      billDate: '2026-11-15',
      currency: 'ILS',
      allocationNumber: number,
      lines: [{ description: 'goods', expenseAccountId: expense, amount: '9000', taxCode: 'VAT' }],
    });
    const mm = await ok('regil.checkBillAllocation', { billId: wrong.id });
    expect(mm['status']).toBe('mismatch');
    expect(String(mm['differences'])).toMatch(/amount/);
    const unknown = await ok('ap.recordBill', {
      vendorId: vendor.id,
      vendorInvoiceNo: 'A-11',
      billDate: '2026-11-15',
      currency: 'ILS',
      allocationNumber: '999888777',
      lines: [{ description: 'goods', expenseAccountId: expense, amount: '7000', taxCode: 'VAT' }],
    });
    expect(await ok('regil.checkBillAllocation', { billId: unknown.id })).toMatchObject({
      status: 'not_found',
    });
  });
});
