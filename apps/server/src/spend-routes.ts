import { createHash } from 'node:crypto';
import { z } from 'zod';
import { extractInvoice, extractReceipt } from '@erp4/ai';
import { canonicalJson, withSession } from '@erp4/kernel';
import {
  addMileage,
  asSystem,
  awardQuote,
  cancelRequest,
  captureInput,
  captureInvoice,
  cardLinesInput,
  categoryNames,
  createPoInput,
  decide,
  decideInput,
  getSettings,
  idInput,
  importCardLines,
  invoiceFile,
  matchInvoicePo,
  mileageInput,
  payInput,
  payInvoice,
  poFromRequest,
  postInput,
  postInvoice,
  postReport,
  readFile,
  reapplyInvoice,
  reimburse,
  scanInput,
  scanReceipt,
  setSettings,
  settingsInput,
  setupSpend,
  storeFile,
  submit,
  submitInput,
  uploadInput,
  type InvoiceRead,
  type ReceiptRead,
} from '@erp4/spend';
import type { PoolClient } from 'pg';
import type { AiRunner } from './ai-routes.ts';
import {
  defineCommand,
  defineQuery,
  idem,
  inCompany,
  principalOf,
  runCommand,
  type Actor,
  type Deps,
} from './api-surface.ts';

/**
 * The Spend apps' commands (Procure, AP capture, Expense; ops/plans/2026-11-30-spend-apps.md).
 * Everything is in the catalog, so REST, OpenAPI and MCP have it from day one; an Engini flow
 * (an inbox, a card feed, a bank) calls the same commands with an API token. Reading a file with
 * AI runs before the write, outside its transaction; the write gets only the checked fields.
 */
export function registerSpend(deps: Deps, ai: AiRunner): void {
  const { bus, runtime } = deps;
  const by = (ctx: { principal: { id: string; onBehalfOf?: string } }) =>
    ctx.principal.onBehalfOf ?? ctx.principal.id;
  const ctxOf = (a: Actor) => ({ principal: principalOf(a), companyIds: a.companyIds });
  const session = (a: Actor, companyId: string) => ({
    principalId: a.userId,
    companyIds: [companyId],
  });

  /** A write that only this server calls (with fields it checked), on the bus but not in the catalog. */
  function internal<S extends z.ZodType<{ companyId: string }>, R extends object>(
    name: string,
    input: S,
    entity: string,
    handle: (c: PoolClient, x: z.infer<S>, user: string) => Promise<R>,
    recordId: (r: R) => string,
  ) {
    bus.register({
      name,
      input,
      authorize: async (ctx, x) => inCompany(ctx.companyIds, x.companyId),
      handle: async (c, x, ctx) => {
        const r = await handle(c, x, by(ctx));
        // The caller's own request (hashed) rides with the result, so a retry can be matched to it.
        const outer = (x as { outer?: string }).outer;
        const result = outer ? { ...r, request: outer } : r;
        return {
          result,
          audit: { companyId: x.companyId, entity, recordId: recordId(r), after: result },
        };
      },
    });
  }

  /** Reads an archived file with the company's AI; never throws (an invoice without AI is typed by hand). */
  async function readWithAi<T>(
    a: Actor,
    companyId: string,
    fileId: string,
    run: (
      llm: Parameters<Parameters<AiRunner['run']>[2]>[0],
      file: { mime: 'application/pdf'; data: string; name: string },
      meter: Parameters<Parameters<AiRunner['run']>[2]>[1],
    ) => Promise<T>,
  ): Promise<{ read: T | null; aiError: string | null }> {
    const f = await withSession(runtime, session(a, companyId), (c) =>
      readFile(c, companyId, fileId),
    );
    if (!f) throw Object.assign(new Error('file not found'), { statusCode: 404 });
    // The model call holds no database connection.
    const file = {
      mime: f.mime as 'application/pdf',
      data: f.content.toString('base64'),
      name: f.name,
    };
    const out = await ai.run(a, companyId, (llm, meter) => run(llm, file, meter));
    if (out.ok) return { read: out.value, aiError: null };
    const body = out.body as { message?: string };
    return { read: null, aiError: String(body.message ?? 'the AI did not answer').slice(0, 300) };
  }

  /** A retry of a capture with the same Idempotency-Key gets the first answer, without a new AI read. */
  const hashOf = (body: unknown) => createHash('sha256').update(canonicalJson(body)).digest('hex');
  const replay = async (
    a: Actor,
    companyId: string,
    key: string,
    command: string,
    outer: string,
  ) => {
    if (!key) return null;
    // The key belongs to the principal that used it (the token, for an agent).
    const r = await withSession(
      runtime,
      { principalId: principalOf(a).id, companyIds: [companyId] },
      (c) =>
        c.query<{ response: { replayed: boolean; result?: unknown } | null }>(
          'select response from core.idempotency_key where principal_id = $1 and key = $2 and command = $3',
          [principalOf(a).id, key, command],
        ),
    );
    const prior = r.rows[0]?.response;
    if (!prior) return null;
    if ((prior.result as { request?: string } | undefined)?.request !== outer)
      throw Object.assign(new Error('Idempotency-Key reused with a different request'), {
        statusCode: 409,
      });
    return { ...prior, replayed: true };
  };
  const guard = (a: Actor, companyId: string) => {
    if (!inCompany(a.companyIds, companyId))
      throw Object.assign(new Error('forbidden'), { statusCode: 403 });
  };
  const fileOrUpload = z.object({
    name: z.string().trim().min(1).max(200),
    mime: uploadInput.shape.mime,
    data: uploadInput.shape.data,
  });

  // ---------------------------------------------------------------- shared
  defineCommand(deps, {
    name: 'spend.upload',
    module: 'spend',
    summary:
      'Archive a file (PDF, PNG, JPEG, WebP or GIF, base64, up to 10 MB) as received. The same file twice is stored once. Returns its id.',
    input: uploadInput,
    operationKey: false,
    entity: 'spend.file',
    handle: (c, x, u) => storeFile(c, x, u),
    recordId: (r) => r.id,
  });
  // Registered by hand: the handler needs to know whether a person or an agent submits.
  bus.register({
    name: 'spend.submit',
    input: submitInput,
    authorize: async (ctx, x) => inCompany(ctx.companyIds, x.companyId),
    handle: async (c, x, ctx) => {
      const r = await submit(c, x, by(ctx), ctx.principal.type !== 'user');
      return {
        result: r,
        audit: { companyId: x.companyId, entity: 'spend.approval', recordId: r.id, after: r },
      };
    },
  });
  deps.catalog.addCommand({
    name: 'spend.submit',
    module: 'spend',
    summary:
      "Send a purchase request, vendor invoice or expense report for approval (by the approval rules; with no rule a person's document is approved at once, an agent's goes to an owner).",
    input: submitInput,
    operationKey: false,
  });
  for (const [verb, ok] of [
    ['approve', true],
    ['reject', false],
  ] as const)
    defineCommand(deps, {
      name: `spend.${verb}`,
      module: 'spend',
      summary: `${ok ? 'Approve' : 'Reject'} the step waiting for you (approvalId), or the pending step of a document (kind and id). People only.`,
      input: decideInput,
      operationKey: false,
      entity: 'spend.approval',
      handle: (c, x, u) => decide(c, x, u, ok),
      recordId: (r) => r.id,
    });
  defineCommand(deps, {
    name: 'spend.setSettings',
    module: 'spend',
    summary: 'Set the mileage rate, the company-card vendor and the default expense account.',
    input: settingsInput,
    operationKey: false,
    entity: 'spend.settings',
    handle: (c, x) => setSettings(c, x),
    recordId: () => 'settings',
  });
  defineCommand(deps, {
    name: 'spend.setup',
    module: 'spend',
    summary: 'Create the starter expense accounts and categories (once; safe to repeat).',
    input: z.object({ companyId: z.uuid(), lang: z.enum(['he', 'en']).optional() }),
    operationKey: false,
    entity: 'exp.category',
    handle: async (c, x, u) => {
      // Category names in the company's language: Hebrew for an Israeli company.
      const country = (
        await c.query<{ country: string }>('select country from core.company where id = $1', [
          x.companyId,
        ])
      ).rows[0]?.country;
      return setupSpend(c, x.companyId, u, x.lang ?? (country === 'IL' ? 'he' : 'en'));
    },
    recordId: () => 'setup',
  });
  defineQuery(deps, {
    name: 'spend.settings',
    module: 'spend',
    summary: 'The Spend settings: mileage rate, company-card vendor, default expense account.',
    path: '/v1/spend/settings',
    run: (c, p) => getSettings(c, p.companyId),
  });
  defineQuery(deps, {
    name: 'spend.inbox',
    module: 'spend',
    summary:
      'How many documents wait in each stage: invoices to review and to approve, requests and reports to approve, approved ones to post.',
    path: '/v1/spend/inbox',
    run: async (c, p) =>
      (
        await c.query(
          `select
             (select count(*) from apinv.invoice where company_id = $1 and archived_at is null and status in ('review', 'duplicate'))::int as invoices_to_review,
             (select count(*) from apinv.invoice where company_id = $1 and archived_at is null and status = 'pending')::int as invoices_to_approve,
             (select count(*) from apinv.invoice where company_id = $1 and archived_at is null and status = 'approved')::int as invoices_to_post,
             (select count(*) from apinv.invoice where company_id = $1 and archived_at is null and status = 'posted')::int as invoices_to_pay,
             (select count(*) from proc.request where company_id = $1 and archived_at is null and status = 'pending')::int as requests_to_approve,
             (select count(*) from exp.report where company_id = $1 and archived_at is null and status = 'submitted')::int as reports_to_approve,
             (select count(*) from exp.report where company_id = $1 and archived_at is null and status = 'posted')::int as reports_to_reimburse`,
          [p.companyId],
        )
      ).rows[0],
  });

  // Uploading the file itself (up to 10 MB, the bytes as the body): JSON bodies are capped at 1 MB.
  void deps.app.register(async (inst) => {
    for (const mime of uploadInput.shape.mime.options)
      inst.addContentTypeParser(
        mime,
        { parseAs: 'buffer', bodyLimit: 10 * 1024 * 1024 },
        (_req, body, done) => done(null, body),
      );
    inst.post<{ Querystring: { companyId?: string; name?: string; kind?: string } }>(
      '/v1/spend/files',
      async (req, reply) => {
        const a = await deps.actorOf(req, reply);
        if (!a) return reply;
        const q = z
          .object({
            companyId: z.uuid(),
            name: z.string().trim().min(1).max(200),
            kind: uploadInput.shape.kind,
          })
          .safeParse(req.query);
        const mime = String(req.headers['content-type'] ?? '')
          .split(';')[0]
          ?.trim();
        if (!q.success || !Buffer.isBuffer(req.body))
          return reply.code(400).send({
            error: 'invalid',
            message: 'send the file as the body, with companyId and name',
          });
        if (!inCompany(a.companyIds, q.data.companyId))
          return reply.code(403).send({ error: 'forbidden' });
        const r = await runCommand(
          deps,
          a,
          'spend.upload',
          { ...q.data, mime, data: req.body.toString('base64') },
          idem(req),
        );
        return reply.code(201).send(r);
      },
    );
  });

  // The original file, for people and API tokens of the company (never as HTML: types are fixed).
  deps.app.get<{ Params: { id: string }; Querystring: { companyId?: string } }>(
    '/v1/spend/files/:id',
    async (req, reply) => {
      const a = await deps.actorOf(req, reply);
      if (!a) return reply;
      const companyId = String(req.query.companyId ?? '');
      if (!z.uuid().safeParse(companyId).success || !z.uuid().safeParse(req.params.id).success)
        return reply.code(400).send({ error: 'invalid' });
      if (!inCompany(a.companyIds, companyId)) return reply.code(403).send({ error: 'forbidden' });
      const f = await withSession(runtime, session(a, companyId), (c) =>
        readFile(c, companyId, req.params.id),
      );
      if (!f) return reply.code(404).send({ error: 'not_found' });
      return reply
        .header('content-type', f.mime)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, max-age=3600')
        .header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`)
        .send(f.content);
    },
  );

  // The demo company's approval rules, written by the demo loader whoever presses load (only in a
  // demo company; never in the catalog).
  internal(
    'spend.demoRule',
    z.object({
      companyId: z.uuid(),
      doc_kind: z.enum(['request', 'invoice', 'expense']),
      min_amount: z.string().regex(/^\d{1,14}(\.\d{1,6})?$/),
      step: z.string().regex(/^\d{1,2}$/),
      approver_id: z.uuid().optional(),
    }),
    'spend.approval_rule',
    async (c, x, u) => {
      const demo = await c.query('select 1 from core.company where id = $1 and demo is not null', [
        x.companyId,
      ]);
      if (!demo.rowCount) throw new Error('demo rules are only for a demo company');
      await asSystem(c);
      const r = await c.query<{ id: string }>(
        `insert into spend.approval_rule (company_id, created_by, doc_kind, min_amount, step, approver_id)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [x.companyId, u, x.doc_kind, x.min_amount, x.step, x.approver_id ?? null],
      );
      return { id: r.rows[0]?.id as string };
    },
    (r) => r.id,
  );

  // ---------------------------------------------------------------- Procure
  defineCommand(deps, {
    name: 'proc.createPO',
    module: 'proc',
    summary: 'Turn an approved purchase request into a purchase order (every line needs an item).',
    input: createPoInput,
    operationKey: false,
    entity: 'proc.request',
    handle: (c, x, u) => poFromRequest(c, x, u),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'proc.cancel',
    module: 'proc',
    summary: 'Cancel a purchase request (draft, rejected or approved, before it is ordered).',
    input: idInput,
    operationKey: false,
    entity: 'proc.request',
    handle: (c, x) => cancelRequest(c, x),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'proc.awardQuote',
    module: 'proc',
    summary:
      "Award a quote: the request for quote's other quotes are declined and the purchase request takes this vendor.",
    input: idInput,
    operationKey: false,
    entity: 'proc.quote',
    handle: (c, x) => awardQuote(c, x),
    recordId: (r) => r.id,
  });

  // ---------------------------------------------------------------- AP capture
  const readSchema = z.custom<InvoiceRead | null>();
  internal(
    'apinv.captureRead',
    captureInput.extend({
      read: readSchema,
      aiError: z.string().nullable(),
      outer: z.string().max(64).optional(),
    }),
    'apinv.invoice',
    (c, x, u) => captureInvoice(c, x, x.read, x.aiError, u),
    (r) => r.id,
  );
  internal(
    'apinv.reapplyRead',
    idInput.extend({
      read: readSchema,
      aiError: z.string().nullable(),
      outer: z.string().max(64).optional(),
    }),
    'apinv.invoice',
    (c, x, u) => reapplyInvoice(c, x, x.read, x.aiError, u),
    (r) => r.id,
  );
  const captureCmd = z
    .object({
      companyId: z.uuid(),
      /** An archived file (spend.upload), or the file itself. */
      fileId: z.uuid().optional(),
      file: fileOrUpload.optional(),
      source: z.enum(['upload', 'email', 'api']).default('api'),
    })
    .refine((x) => Boolean(x.fileId) !== Boolean(x.file), 'give fileId or file');
  deps.catalog.addCommand({
    name: 'apinv.capture',
    module: 'apinv',
    summary:
      "Capture a vendor invoice from a file: archived, read by the company's AI (vendor, number, dates, lines, tax, total), matched to the vendor and PO, coded from the vendor's last bill, checked for duplicates. An Engini inbox flow calls this for every invoice email.",
    input: captureCmd,
    operationKey: false,
    execute: async (raw, body, key) => {
      const a = raw as Actor;
      const x = captureCmd.parse(body);
      guard(a, x.companyId);
      const outer = hashOf(body);
      const prior = await replay(a, x.companyId, key, 'apinv.captureRead', outer);
      if (prior) return prior;
      const fileId = x.fileId
        ? x.fileId
        : (
            (await bus.execute(
              'spend.upload',
              { companyId: x.companyId, ...x.file, kind: 'invoice' },
              ctxOf(a),
              key ? `${key}:file` : '',
            )) as { result: { id: string } }
          ).result.id;
      const { read, aiError } = await readWithAi(a, x.companyId, fileId, (llm, file, meter) =>
        extractInvoice(llm, file, meter),
      );
      return bus.execute(
        'apinv.captureRead',
        { companyId: x.companyId, fileId, source: x.source, read, aiError, outer },
        ctxOf(a),
        key,
      ) as Promise<{ replayed: boolean; result?: unknown }>;
    },
  });
  deps.catalog.addCommand({
    name: 'apinv.extract',
    module: 'apinv',
    summary: "Read an invoice's file again with AI (only while it is in review).",
    input: idInput,
    operationKey: false,
    execute: async (raw, body, key) => {
      const a = raw as Actor;
      const x = idInput.parse(body);
      guard(a, x.companyId);
      const outer = hashOf(body);
      const prior = await replay(a, x.companyId, key, 'apinv.reapplyRead', outer);
      if (prior) return prior;
      const fileId = await withSession(runtime, session(a, x.companyId), (c) =>
        invoiceFile(c, x.companyId, x.id),
      );
      if (!fileId)
        throw Object.assign(new Error('this invoice has no file to read'), { statusCode: 422 });
      const { read, aiError } = await readWithAi(a, x.companyId, fileId, (llm, file, meter) =>
        extractInvoice(llm, file, meter),
      );
      return bus.execute(
        'apinv.reapplyRead',
        { ...x, read, aiError, outer },
        ctxOf(a),
        key,
      ) as Promise<{
        replayed: boolean;
        result?: unknown;
      }>;
    },
  });
  defineCommand(deps, {
    name: 'apinv.matchPo',
    module: 'apinv',
    summary:
      "Pair an invoice's lines with its purchase order's received, unbilled lines (by item name or order), for a 3-way match.",
    input: idInput,
    operationKey: false,
    entity: 'apinv.invoice',
    handle: (c, x) => matchInvoicePo(c, x),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'apinv.post',
    module: 'apinv',
    summary:
      'Post an approved invoice to the books as an AP bill (3-way matched when its lines are paired with PO lines). A foreign-currency invoice takes a rate.',
    input: postInput,
    operationKey: false,
    entity: 'apinv.invoice',
    handle: (c, x, u) => postInvoice(c, x, u),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'apinv.pay',
    module: 'apinv',
    summary:
      "Record the payment of a posted invoice from a bank account (default: the company's account in its currency). The bank transfer itself runs through Engini.",
    input: payInput,
    operationKey: false,
    entity: 'apinv.invoice',
    handle: (c, x, u) => payInvoice(c, x, u),
    recordId: (r) => r.id,
  });

  // ---------------------------------------------------------------- Expense
  internal(
    'exp.scanRead',
    scanInput.extend({
      read: z.custom<ReceiptRead | null>(),
      aiError: z.string().nullable(),
      outer: z.string().max(64).optional(),
    }),
    'exp.expense',
    (c, x, u) => scanReceipt(c, x, x.read, x.aiError, u),
    (r) => r.id,
  );
  const scanCmd = scanInput
    .omit({ fileId: true })
    .extend({ fileId: z.uuid().optional(), file: fileOrUpload.optional() })
    .refine((x) => Boolean(x.fileId) !== Boolean(x.file), 'give fileId or file');
  deps.catalog.addCommand({
    name: 'exp.scan',
    module: 'exp',
    summary:
      "Scan a receipt (PDF or photo): archived, read by the company's AI (merchant, date, total, tax, category) and filed as an expense; a matching company-card line is completed instead.",
    input: scanCmd,
    operationKey: false,
    execute: async (raw, body, key) => {
      const a = raw as Actor;
      const x = scanCmd.parse(body);
      guard(a, x.companyId);
      const outer = hashOf(body);
      const prior = await replay(a, x.companyId, key, 'exp.scanRead', outer);
      if (prior) return prior;
      const fileId = x.fileId
        ? x.fileId
        : (
            (await bus.execute(
              'spend.upload',
              { companyId: x.companyId, ...x.file, kind: 'receipt' },
              ctxOf(a),
              key ? `${key}:file` : '',
            )) as { result: { id: string } }
          ).result.id;
      const names = (
        await withSession(runtime, session(a, x.companyId), (c) => categoryNames(c, x.companyId))
      ).map((k) => k.name);
      const { read, aiError } = await readWithAi(a, x.companyId, fileId, (llm, file, meter) =>
        extractReceipt(llm, file, names, meter),
      );
      const rest: Partial<typeof x> = { ...x };
      delete rest.file;
      return bus.execute(
        'exp.scanRead',
        { ...rest, fileId, read, aiError, outer },
        ctxOf(a),
        key,
      ) as Promise<{ replayed: boolean; result?: unknown }>;
    },
  });
  defineCommand(deps, {
    name: 'exp.mileage',
    module: 'exp',
    summary: "Add a car trip as an expense at the company's rate per km.",
    input: mileageInput,
    operationKey: false,
    entity: 'exp.expense',
    handle: (c, x, u) => addMileage(c, x, u),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'exp.importCardLines',
    module: 'exp',
    summary:
      'Add company-card transactions for an employee (from a card feed through Engini); each card reference is added once. Receipts scanned later attach to them.',
    input: cardLinesInput,
    operationKey: false,
    entity: 'exp.expense',
    handle: (c, x, u) => importCardLines(c, x, u),
    recordId: () => 'card-lines',
  });
  defineCommand(deps, {
    name: 'exp.post',
    module: 'exp',
    summary:
      'Post an approved expense report: a bill to the employee for personal spend, and one to the card vendor for company-card spend.',
    input: postInput,
    operationKey: false,
    entity: 'exp.report',
    handle: (c, x, u) => postReport(c, x, u),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'exp.reimburse',
    module: 'exp',
    summary:
      'Record the reimbursement of a posted report to the employee (the transfer itself runs through Engini).',
    input: payInput,
    operationKey: false,
    entity: 'exp.report',
    handle: (c, x, u) => reimburse(c, x, u),
    recordId: (r) => r.id,
  });
}
