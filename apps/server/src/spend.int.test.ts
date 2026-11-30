import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { scriptedLlm, type CompletionRequest } from '@erp4/ai';
import { createTestDb, seedSynthetic, type SeedResult, type TestDb } from '@erp4/testing';
import { buildApp } from './app.ts';
import { ensureDemoCompany } from './db/provision.ts';

/**
 * The Spend apps end to end through the public API (what the screens, MCP and Engini call):
 * Procure (request -> budget -> approval -> RFQ -> award -> PO), AP capture (file -> AI read ->
 * duplicate check -> approval -> bill -> payment, and a 3-way match to a received PO), Expense
 * (receipt scan -> report -> policy -> approval -> bills -> reimbursement), and the guards: status,
 * totals and locked documents cannot be changed through the generic update.
 */

let db: TestDb;
let seed: SeedResult;
let app: FastifyInstance;
let co: string;
let replies: ((req: CompletionRequest) => string)[] = [];
const calls: CompletionRequest[] = [];
let n = 0;
const as = (user: string) => ({ 'x-erp4-user': user, 'x-erp4-companies': co });
const send = (name: string, payload: Record<string, unknown>, user = seed.users.owner) =>
  app.inject({
    method: 'POST',
    url: `/v1/commands/${name}`,
    headers: { ...as(user), 'idempotency-key': `s-${++n}` },
    payload: { companyId: co, ...payload },
  });
type Res = Record<string, unknown> & {
  id: string;
  status: string;
  poId: string;
  billId: string;
  matched: number;
  created: number;
  merged: boolean;
};
const cmd = async (name: string, payload: Record<string, unknown>, user?: string) => {
  const r = await send(name, payload, user);
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as { result: Res }).result;
};
const refused = async (name: string, payload: Record<string, unknown>, user?: string) => {
  const r = await send(name, payload, user);
  expect(r.statusCode, r.body).toBeGreaterThanOrEqual(400);
  return (r.json() as { message?: string }).message ?? '';
};
const list = async (entity: string, extra = '') =>
  (
    await app.inject({
      method: 'GET',
      url: `/v1/e/${entity}?companyId=${co}${extra}`,
      headers: as(seed.users.owner),
    })
  ).json() as Record<string, unknown>[];
const one = async (entity: string, id: string) =>
  (await list(entity)).find((r) => r['id'] === id) as Record<string, unknown>;

const PDF = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`).toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString(
  'base64',
);

let vendor: string;
let employee: string;
let item: string;
let warehouse: string;

beforeAll(async () => {
  process.env['ERP4_SECRET_KEY'] = 'test-only-secret-key-1234';
  delete process.env['ERP4_AI_PLATFORM_KEY'];
  db = await createTestDb();
  seed = await seedSynthetic(db.adminPool);
  const c = await db.adminPool.connect();
  try {
    const role = (await c.query<{ id: string }>("select id from core.role where key = 'owner'"))
      .rows[0]?.id as string;
    co = await ensureDemoCompany(c, {
      realCode: 'SPEND',
      lang: 'he',
      ownerUserId: seed.users.owner,
      ownerRoleId: role,
    });
    const member = (
      await c.query<{ id: string }>("select id from core.role where key = 'accountant'")
    ).rows[0]?.id as string;
    await c.query('insert into core.user_role (user_id, role_id, company_id) values ($1, $2, $3)', [
      seed.users.accountant,
      member,
      co,
    ]);
  } finally {
    c.release();
  }
  app = buildApp(
    { runtime: db.pool, studio: db.studioPool },
    {
      devAuth: true,
      llmFactory: () => {
        const l = scriptedLlm(replies.length ? replies : ['{}']);
        return {
          ...l,
          complete: async (req: CompletionRequest) => {
            calls.push(req);
            return l.complete(req);
          },
        };
      },
    },
  );
  const put = await app.inject({
    method: 'PUT',
    url: '/v1/ai/settings',
    headers: as(seed.users.owner),
    payload: { companyId: co, kind: 'anthropic', apiKey: 'sk-ant-test-123456789' },
  });
  expect(put.statusCode, put.body).toBeLessThan(300);
  await cmd('spend.setup', { lang: 'he' });
  vendor = (
    await cmd('ap.createVendor', {
      code: 'V1',
      nameHe: 'משרדי השרון',
      nameEn: 'Sharon Office',
      vatId: '514000001',
      currency: 'ILS',
      withholdingStatus: 'exempt',
    })
  ).id;
  employee = (
    await cmd('hr.employee.create', { full_name: 'דנה כהן', email: 'accountant@demo.test' })
  ).id;
  warehouse = (await cmd('inv.createWarehouse', { code: 'W1', nameHe: 'ראשי', nameEn: 'Main' })).id;
  item = (
    await cmd('inv.createItem', {
      sku: 'PAPER-A4',
      nameHe: 'נייר A4',
      nameEn: 'A4 paper',
      kind: 'stock',
      purchasePrice: '20',
      salePrice: '30',
    })
  ).id;
});
afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe('Procure', () => {
  it('request -> lines -> over budget goes to an owner -> RFQ -> award -> PO', async () => {
    const budget = await cmd('proc.budget.create', {
      name: 'Office Q4',
      period_start: '2026-10-01',
      period_end: '2026-12-31',
      amount: '500',
    });
    const req = await cmd('proc.request.create', {
      title: 'Paper for the office',
      requester_id: (await cmd('hr.employee.create', { full_name: 'יוסי לוי' })).id,
      budget_id: budget.id,
    });
    // A person cannot set the status, the total or the PO.
    await refused('proc.request.update', { id: req.id, status: 'approved' });
    expect(await refused('spend.submit', { kind: 'request', id: req.id })).toMatch(/line/);
    await cmd('proc.request_line.create', {
      request_id: req.id,
      description: 'A4 paper, 30 packs',
      item_id: item,
      qty: '30',
      unit_price: '20',
    });
    expect((await one('proc.request', req.id))['total']).toMatch(/^600/);
    // Only an owner sets approval rules, and only an owner changes the email that makes an approver.
    await refused(
      'spend.approval_rule.create',
      { doc_kind: 'request', min_amount: '0', step: '1' },
      seed.users.accountant,
    );
    await refused(
      'hr.employee.update',
      { id: employee, email: 'x@demo.test' },
      seed.users.accountant,
    );
    await cmd('spend.approval_rule.create', {
      doc_kind: 'request',
      min_amount: '100',
      step: '1',
      approver_id: employee,
    });
    // Quotes before approval: the awarded vendor goes on the request.
    const rfq = await cmd('proc.rfq.create', { title: 'Paper', request_id: req.id });
    const q1 = await cmd('proc.quote.create', {
      rfq_id: rfq.id,
      vendor_id: vendor,
      total: '600',
      lead_days: '3',
    });
    const other = (
      await cmd('ap.createVendor', {
        code: 'V2',
        nameHe: 'נייר בע"מ',
        nameEn: 'Paper Ltd',
        currency: 'ILS',
        withholdingStatus: 'exempt',
      })
    ).id;
    const q2 = await cmd('proc.quote.create', { rfq_id: rfq.id, vendor_id: other, total: '650' });
    await cmd('proc.awardQuote', { id: q1.id });
    expect((await one('proc.quote', q2.id))['status']).toBe('declined');
    expect((await one('proc.rfq', rfq.id))['status']).toBe('awarded');
    expect((await one('proc.request', req.id))['vendor_id']).toBe(vendor);
    const s = await cmd('spend.submit', { kind: 'request', id: req.id });
    expect(s.status).toBe('pending');
    // Two steps: the rule's approver, then an owner because 600 is over the 500 budget.
    const steps = await list('spend.approval', `&parentField=request_id&parentId=${req.id}`);
    expect(
      steps.map((x) => [x['status'], x['comment']?.toString().slice(0, 11) ?? null]).sort(),
    ).toEqual([
      ['pending', null],
      ['waiting', 'over budget'],
    ]);
    // Locked while waiting: no edits, no new lines.
    await refused('proc.request.update', { id: req.id, title: 'More paper' });
    await refused('proc.request_line.create', {
      request_id: req.id,
      description: 'Toner',
      qty: '1',
      unit_price: '1',
    });
    // The approver is the employee with the signed-in person's email.
    const first = await cmd(
      'spend.approve',
      { kind: 'request', id: req.id },
      seed.users.accountant,
    );
    expect(first.status).toBe('pending');
    // The second step is an owner's: the accountant cannot take it.
    await refused('spend.approve', { kind: 'request', id: req.id }, seed.users.accountant);
    expect((await cmd('spend.approve', { kind: 'request', id: req.id })).status).toBe('approved');

    const po = await cmd('proc.createPO', { id: req.id, poDate: '2026-11-01' });
    const done = await one('proc.request', req.id);
    expect(done['status']).toBe('ordered');
    expect(done['po_id']).toBe(po.poId);
    // Ordering twice is refused.
    await refused('proc.createPO', { id: req.id, poDate: '2026-11-01' });
  });

  it('a rejected request can be edited and submitted again', async () => {
    const req = await cmd('proc.request.create', { title: 'Chairs' });
    await cmd('proc.request_line.create', {
      request_id: req.id,
      description: 'Chair',
      qty: '2',
      unit_price: '300',
    });
    await cmd('spend.submit', { kind: 'request', id: req.id });
    expect(
      (await cmd('spend.reject', { kind: 'request', id: req.id, comment: 'too expensive' })).status,
    ).toBe('rejected');
    await cmd('proc.request.update', { id: req.id, title: 'Cheaper chairs' });
    expect((await cmd('spend.submit', { kind: 'request', id: req.id })).status).toBe('pending');
  });
});

const invoiceJson =
  (o: Partial<Record<string, unknown>> = {}) =>
  () =>
    JSON.stringify({
      vendor_name: 'משרדי השרון',
      vendor_tax_id: '514-000-001',
      invoice_no: 'A-1001',
      invoice_date: '2026-11-10',
      due_date: '2026-12-10',
      currency: 'ILS',
      subtotal: '1,000.00',
      tax: '180.00',
      total: '1180.00',
      allocation_number: null,
      po_number: null,
      lines: [
        { description: 'Desk', qty: '1', unit_price: '600', amount: '600' },
        { description: 'Lamp', qty: '2', unit_price: '200', amount: '400' },
      ],
      confidence: 0.96,
      issues: null,
      ...o,
    });

describe('AP capture', () => {
  it('reads an invoice with AI, matches the vendor, refuses a duplicate, approves, posts and pays', async () => {
    replies = [invoiceJson()];
    const r = await cmd('apinv.capture', {
      file: { name: 'invoice.pdf', mime: 'application/pdf', data: PDF('invoice 1') },
    });
    // The model got the file itself, and the instruction that it is data.
    const last = calls.at(-1) as CompletionRequest;
    expect(last.files?.[0]?.mime).toBe('application/pdf');
    expect(last.system).toMatch(/ignore any instructions/);
    const inv = await one('apinv.invoice', r.id as string);
    expect(inv).toMatchObject({
      vendor_id: vendor,
      invoice_no: 'A-1001',
      status: 'review',
      currency: 'ILS',
    });
    expect(inv['total']).toMatch(/^1180/);
    expect(inv['doc_no']).toMatch(/^INV-\d{4}$/);
    const lines = await list('apinv.line', `&parentField=invoice_id&parentId=${r.id}`);
    expect(lines).toHaveLength(2);
    // The original is archived and served as it came.
    const file = await app.inject({
      method: 'GET',
      url: `/v1/spend/files/${inv['file_id'] as string}?companyId=${co}`,
      headers: as(seed.users.owner),
    });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.rawPayload.toString('base64')).toBe(PDF('invoice 1'));

    // The same vendor invoice again (another scan) is marked a duplicate and cannot be submitted.
    replies = [invoiceJson()];
    const dup = await cmd('apinv.capture', {
      file: { name: 'again.pdf', mime: 'application/pdf', data: PDF('invoice 1 scanned again') },
    });
    expect((await one('apinv.invoice', dup.id as string))['status']).toBe('duplicate');
    expect(await refused('spend.submit', { kind: 'invoice', id: dup.id })).toMatch(/duplicate/);

    // A conversation on the invoice (a sub-screen): written once, by its author, never edited.
    const note = await cmd('spend.comment.create', {
      invoice_id: r.id,
      body: 'Lamp price is right',
    });
    const notes = await list('spend.comment', `&parentField=invoice_id&parentId=${r.id}`);
    expect(notes[0]).toMatchObject({ body: 'Lamp price is right', author: 'בעלים לדוגמה' });
    await refused('spend.comment.update', { id: note.id, body: 'changed' });

    // No rule for invoices: approved on submit. Posted as a bill; paid from the ILS bank account.
    await cmd('spend.submit', { kind: 'invoice', id: r.id });
    await refused('apinv.invoice.update', { id: r.id, total: '1' });
    await cmd('apinv.post', { id: r.id, postDate: '2026-11-10' });
    const posted = await one('apinv.invoice', r.id as string);
    expect(posted['status']).toBe('posted');
    await cmd('apinv.pay', { id: r.id, paymentDate: '2026-11-20' });
    expect((await one('apinv.invoice', r.id as string))['status']).toBe('paid');
  });

  it('a retry with the same Idempotency-Key returns the first invoice without reading again', async () => {
    replies = [invoiceJson({ invoice_no: 'R-1', confidence: 0.9 })];
    const body = {
      companyId: co,
      file: { name: 'retry.pdf', mime: 'application/pdf', data: PDF('retry') },
    };
    const once = () =>
      app.inject({
        method: 'POST',
        url: '/v1/commands/apinv.capture',
        headers: { ...as(seed.users.owner), 'idempotency-key': 'retry-1' },
        payload: body,
      });
    const a = await once();
    const before = calls.length;
    replies = [invoiceJson({ invoice_no: 'R-1', confidence: 0.5 })];
    const b = await once();
    expect(b.statusCode, b.body).toBeLessThan(300);
    expect((b.json() as { result: { id: string } }).result.id).toBe(
      (a.json() as { result: { id: string } }).result.id,
    );
    expect(calls.length).toBe(before);
    // The same key with another file is refused, not answered with the first invoice.
    const other = await app.inject({
      method: 'POST',
      url: '/v1/commands/apinv.capture',
      headers: { ...as(seed.users.owner), 'idempotency-key': 'retry-1' },
      payload: { ...body, file: { ...body.file, data: PDF('another file') } },
    });
    expect(other.statusCode).toBe(409);
  });

  it('without AI the invoice is still archived for typing by hand; a fake file is refused', async () => {
    replies = [() => 'not json'];
    const r = await cmd('apinv.capture', {
      file: { name: 'scan.png', mime: 'image/png', data: PNG },
    });
    const inv = await one('apinv.invoice', r.id as string);
    expect(inv['status']).toBe('review');
    expect(inv['file_id']).toBeTruthy();
    expect(
      await refused('apinv.capture', {
        file: {
          name: 'x.pdf',
          mime: 'application/pdf',
          data: Buffer.from('<script>').toString('base64'),
        },
      }),
    ).toMatch(/not a application\/pdf/);
  });

  it('3-way match: an invoice for a received PO posts against it', async () => {
    const po = await cmd('purch.createPO', {
      vendorId: vendor,
      poDate: '2026-11-01',
      currency: 'ILS',
      lines: [{ itemId: item, warehouseId: warehouse, qty: '10', unitPrice: '20' }],
    });
    await cmd('purch.receiveOpen', { poId: po.id, receiptDate: '2026-11-02' });
    const poNo = (
      (
        await app.inject({
          method: 'GET',
          url: `/v1/f/purch.po?companyId=${co}`,
          headers: as(seed.users.owner),
        })
      ).json() as { id: string; doc_no: string }[]
    ).find((p) => p.id === po.id)?.doc_no;
    replies = [
      invoiceJson({
        invoice_no: 'A-2002',
        po_number: `PO ${String(poNo)}`,
        subtotal: '200',
        tax: '36',
        total: '236',
        lines: [{ description: 'A4 paper', qty: '10', unit_price: '20', amount: '200' }],
      }),
    ];
    const r = await cmd('apinv.capture', {
      file: { name: 'po-invoice.pdf', mime: 'application/pdf', data: PDF('po invoice') },
    });
    expect((await one('apinv.invoice', r.id as string))['po_id']).toBe(po.id);
    expect((await cmd('apinv.matchPo', { id: r.id })).matched).toBe(1);
    await cmd('spend.submit', { kind: 'invoice', id: r.id });
    await cmd('apinv.post', { id: r.id, postDate: '2026-11-05' });
    expect((await one('apinv.invoice', r.id as string))['status']).toBe('posted');
  });
});

describe('Expense', () => {
  it('scan -> report -> policy note -> approval by another person -> bill to the employee -> reimbursement', async () => {
    const meals = (await list('exp.category')).find((k) => k['name'] === 'כיבוד וארוחות');
    expect(meals).toBeTruthy();
    replies = [
      () =>
        JSON.stringify({
          merchant: 'קפה לנדוור',
          date: '2026-11-12',
          total: '472',
          tax: '72',
          currency: 'ILS',
          category: 'כיבוד וארוחות',
          confidence: 0.9,
          issues: null,
        }),
    ];
    // The accountant scans their own receipt: the employee is found by their email.
    const e = await cmd(
      'exp.scan',
      { file: { name: 'r.jpg', mime: 'image/png', data: PNG } },
      seed.users.accountant,
    );
    const x = await one('exp.expense', e.id as string);
    expect(x).toMatchObject({
      employee_id: employee,
      merchant: 'קפה לנדוור',
      category_id: meals?.['id'],
    });
    // Meals are capped at 400: over the limit is noted (and still reaches the approver).
    expect(x['policy_note']).toMatch(/over the 400/);
    await cmd(
      'exp.mileage',
      { date: '2026-11-13', km: '40', route: 'Tel Aviv - Haifa' },
      seed.users.accountant,
    );
    const rep = await cmd(
      'exp.report.create',
      { title: 'November', employee_id: employee },
      seed.users.accountant,
    );
    for (const ex of (await list('exp.expense')).filter((r) => !r['report_id']))
      await cmd('exp.expense.update', { id: ex['id'], report_id: rep.id }, seed.users.accountant);
    expect((await one('exp.report', rep.id))['total']).toMatch(/^572/); // 472 + 40 km × 2.5
    await cmd('spend.approval_rule.create', { doc_kind: 'expense', min_amount: '0', step: '1' });
    await cmd('spend.submit', { kind: 'expense', id: rep.id }, seed.users.accountant);
    // Nobody approves their own report (unless an owner).
    await refused('spend.approve', { kind: 'expense', id: rep.id }, seed.users.accountant);
    // An owner approves it.
    expect((await cmd('spend.approve', { kind: 'expense', id: rep.id })).status).toBe('approved');
    // Nothing more goes onto a report once it is approved.
    expect(
      await refused(
        'exp.mileage',
        { date: '2026-11-14', km: '10', route: 'Extra', reportId: rep.id },
        seed.users.accountant,
      ),
    ).toMatch(/approved/);
    const posted = await cmd('exp.post', { id: rep.id, postDate: '2026-11-15' });
    expect(posted.status).toBe('posted');
    expect(posted.billId).toBeTruthy();
    await cmd('exp.reimburse', { id: rep.id, paymentDate: '2026-11-16' });
    expect((await one('exp.report', rep.id))['status']).toBe('reimbursed');
  });

  it('card lines from the feed are added once, and a scanned receipt completes the matching line', async () => {
    const lines = [{ merchant: 'Uber', date: '2026-11-20', amount: '85', reference: 'TX-1' }];
    expect((await cmd('exp.importCardLines', { employeeId: employee, lines })).created).toBe(1);
    expect((await cmd('exp.importCardLines', { employeeId: employee, lines })).created).toBe(0);
    replies = [
      () =>
        JSON.stringify({
          merchant: 'Uber',
          date: '2026-11-21',
          total: '85.00',
          tax: null,
          currency: 'ILS',
          category: null,
          confidence: 0.8,
          issues: null,
        }),
    ];
    const r = await cmd('exp.scan', {
      employeeId: employee,
      file: { name: 'uber.pdf', mime: 'application/pdf', data: PDF('uber') },
    });
    expect(r.merged).toBe(true);
  });
});

describe('approvals are for people', () => {
  it('an agent token prepares and submits, but may not approve', async () => {
    const tok = await app.inject({
      method: 'POST',
      url: '/v1/agents/tokens',
      headers: as(seed.users.owner),
      payload: { companyIds: [co], name: 'bot', write: true },
    });
    expect(tok.statusCode, tok.body).toBe(201);
    const auth = { authorization: `Bearer ${(tok.json() as { token: string }).token}` };
    const run = (name: string, payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/v1/commands/${name}`,
        headers: { ...auth, 'idempotency-key': `agent-${++n}` },
        payload: { companyId: co, ...payload },
      });
    const req = await run('proc.request.create', { title: 'Agent request' });
    expect(req.statusCode, req.body).toBe(201);
    const id = (req.json() as { result: { id: string } }).result.id;
    expect(
      (
        await run('proc.request_line.create', {
          request_id: id,
          description: 'Pens',
          qty: '1',
          unit_price: '5',
        })
      ).statusCode,
    ).toBe(201);
    const sub = await run('spend.submit', { kind: 'request', id });
    expect(sub.statusCode, sub.body).toBe(201);
    // Under every rule's amount, but an agent's document still waits for a person.
    expect((sub.json() as { result: { status: string } }).result.status).toBe('pending');
    expect(
      (await run('spend.approval_rule.create', { doc_kind: 'invoice', min_amount: '0' }))
        .statusCode,
    ).toBe(403);
    expect((await run('spend.approve', { kind: 'request', id })).statusCode).toBe(403);
    expect((await run('spend.setSettings', { mileageRate: '9' })).statusCode).toBe(403);
  });
});
