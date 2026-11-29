import { createHash, randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { Pool, PoolClient } from 'pg';
import { appendAudit, canonicalJson, withSession } from '@erp4/kernel';
import { issueCreditNote, issueInvoice } from '@erp4/ar';
import {
  approvalRequest,
  eligibility,
  readApproval,
  type ApprovalOutcome,
} from './ita/approval.ts';
import { endpoints } from './ita/endpoints.ts';
import { transport } from './ita/transport.ts';
import { accessToken, settingsOf } from './oauth.ts';

/**
 * Allocation-number workflow (IL-R1..R4; ita-invoices-api.md §3, §7, §8, §11).
 * Network calls never run inside a database transaction: (1) lock the invoice's allocation row
 * and mark it "sending"; (2) call the ITA; (3) record the outcome on the row and the invoice.
 * The ITA invoice id is our invoice id, stable for life, so a retry, a decision or a
 * re-request after a hearing always refers to the same document.
 */

export class AllocationError extends Error {}

export interface Who {
  userId: string;
  companyIds: string[];
  principalType: 'user' | 'agent' | 'service';
  principalId: string;
}

export type AllocationResult =
  | { status: 'not_required'; reason: string }
  | { status: 'approved'; confirmationNumber: string; printed: string; replayed: boolean }
  | { status: 'refused'; code: number; options: string[] }
  | { status: 'decided'; decision: string }
  | { status: 'invalid'; errors: { code: number; message: string; param?: string }[] }
  | { status: 'error'; retryable: true; message: string };

const audit = (
  c: PoolClient,
  who: Who,
  companyId: string,
  command: string,
  recordId: string,
  after: unknown,
) =>
  appendAudit(c, {
    principalType: who.principalType,
    principalId: who.principalId,
    onBehalfOf: who.principalType === 'user' ? undefined : who.userId,
    companyId,
    command,
    entity: 'regil.allocation',
    recordId,
    payloadHash: createHash('sha256').update(canonicalJson(after)).digest('hex'),
    after,
    correlationId: randomUUID(),
  });

const REFUSAL_OPTIONS = ['cancel', 'continue', 'reverse_charge', 'hearing'];

interface Prepared {
  request: Record<string, unknown>;
  url: string;
  token: string;
}

/** Step 1: decide, build the request and mark the row "sending" (one transaction). */
async function prepare(
  c: PoolClient,
  who: Who,
  companyId: string,
  invoiceId: string,
  force: boolean,
): Promise<AllocationResult | Prepared> {
  const s = await settingsOf(c, companyId);
  if (!s)
    throw new AllocationError(
      'set up the Israeli regulation pack first (dealer number, software number)',
    );
  const inv = await c.query<{
    doc_type: string;
    doc_no: string;
    issue_date: string;
    created_on: string;
    subtotal: string;
    vat_amount: string;
    total: string;
    total_func: string;
    rate: string;
    vat_id: string | null;
    is_licensed_dealer: boolean;
    customer_name: string;
  }>(
    `select i.doc_type, i.doc_no::text, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, to_char(i.created_at, 'YYYY-MM-DD') as created_on,
            i.subtotal, i.vat_amount, i.total, i.total_func, i.rate, c.vat_id, c.is_licensed_dealer, c.name_he as customer_name
       from ar.invoice i join ar.customer c on c.id = i.customer_id
      where i.id = $1 and i.company_id = $2
      for update of i`,
    [invoiceId, companyId],
  );
  const i = inv.rows[0];
  if (!i) throw new AllocationError('invoice not found');
  const prior = await c.query<{
    status: string;
    confirmation_number: string | null;
    printed_number: string | null;
    error_code: number | null;
    decision: string | null;
    fresh: boolean;
  }>(
    `select status, confirmation_number, printed_number, error_code, decision,
            updated_at > now() - interval '5 minutes' as fresh
       from regil.allocation where invoice_id = $1 for update`,
    [invoiceId],
  );
  const p = prior.rows[0];
  if (p?.status === 'approved')
    return {
      status: 'approved',
      confirmationNumber: p.confirmation_number as string,
      printed: p.printed_number as string,
      replayed: true,
    };
  // Another request for this invoice is on its way to the ITA: never send twice at once.
  if (p?.status === 'sending' && p.fresh)
    return {
      status: 'error',
      retryable: true,
      message: 'a request for this invoice is already in progress; check again in a minute',
    };
  // A cancelled or replaced invoice must never get a second number.
  if (p?.decision === 'cancel' || p?.decision === 'reverse_charge')
    return { status: 'decided', decision: p.decision };
  // After a hearing or "continue", the ITA expects a re-request with the same invoice id (§8):
  // only an explicit request (force) sends again.
  if (p?.status === 'decided' && !force)
    return { status: 'decided', decision: p.decision as string };
  if (p?.status === 'refused' && !force)
    return { status: 'refused', code: p.error_code ?? 460, options: REFUSAL_OPTIONS };

  const rate = new Decimal(i.rate);
  const subtotalFunc = new Decimal(i.subtotal)
    .times(rate)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const vatFunc = new Decimal(i.total_func).minus(subtotalFunc);
  const t = await c.query<{ amount: string }>(
    'select amount from tax.allocation_threshold where valid_from <= $1::date order by valid_from desc limit 1',
    [i.issue_date],
  );
  const e = eligibility(
    {
      docType: i.doc_type,
      subtotalFunc,
      vatFunc,
      customerIsDealer: i.is_licensed_dealer,
      customerVatId: i.vat_id,
    },
    t.rows[0]?.amount ?? null,
  );
  // A credit note never gets a number; on request, any other invoice with a dealer customer may.
  const allowedByRequest = force && i.doc_type === 'tax_invoice' && Boolean(i.vat_id);
  if (!e.required && !allowedByRequest) {
    if (!p)
      await c.query(
        "insert into regil.allocation (company_id, invoice_id, ita_invoice_id, status, error) values ($1,$2,$3,'not_required',$4)",
        [companyId, invoiceId, invoiceId, e.required ? null : e.reason],
      );
    return { status: 'not_required', reason: e.required ? 'required' : e.reason };
  }
  const lines = await c.query<{
    description: string;
    quantity: string;
    unit_price: string;
    line_net: string;
    tax_rate: string;
    line_vat: string;
  }>(
    'select description, quantity, unit_price, line_net, tax_rate, line_vat from ar.invoice_line where invoice_id = $1 order by line_no',
    [invoiceId],
  );
  const user = await c.query<{ display_name: string }>(
    'select display_name from core.app_user where id = $1',
    [who.userId],
  );
  const conv = (v: string) => new Decimal(v).times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const request = approvalRequest({
    invoiceId,
    docType: i.doc_type,
    vatNumber: s.vat_number,
    softwareNumber: s.software_number,
    userName: user.rows[0]?.display_name ?? 'ERP4',
    docNo: i.doc_no,
    customerVatId: i.vat_id as string,
    customerName: i.customer_name,
    invoiceDate: i.issue_date,
    issuanceDate: i.created_on,
    subtotal: subtotalFunc,
    vat: vatFunc,
    total: new Decimal(i.total_func),
    lines: lines.rows.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unitPrice: conv(l.unit_price),
      total: conv(l.line_net),
      vatRate: l.tax_rate,
      vat: conv(l.line_vat),
    })),
  });
  await c.query(
    `insert into regil.allocation (company_id, invoice_id, ita_invoice_id, status, request, attempts, forced)
     values ($1,$2,$3,'sending',$4,1,$5)
     on conflict (invoice_id) do update set status = 'sending', request = excluded.request,
       attempts = regil.allocation.attempts + 1, forced = regil.allocation.forced or excluded.forced, updated_at = now()`,
    [companyId, invoiceId, invoiceId, request, force],
  );
  await c.query(
    "update ar.invoice set allocation_status = 'pending' where id = $1 and company_id = $2",
    [invoiceId, companyId],
  );
  return {
    request,
    url: endpoints(s.environment).approval,
    token: await accessToken(c, companyId),
  };
}

/** Step 3: record what the ITA answered on the row and the invoice. */
async function record(
  c: PoolClient,
  who: Who,
  companyId: string,
  invoiceId: string,
  o: ApprovalOutcome,
  raw: unknown,
): Promise<AllocationResult> {
  const set = (status: string, extra: Record<string, unknown>) =>
    c.query(
      `update regil.allocation set status = $2, response = $3, confirmation_number = $4, printed_number = $5,
         error_code = $6, error = $7, updated_at = now() where invoice_id = $1 and status = 'sending'`,
      [
        invoiceId,
        status,
        JSON.stringify(raw),
        extra['n'] ?? null,
        extra['p'] ?? null,
        extra['code'] ?? null,
        extra['error'] ?? null,
      ],
    );
  // A late answer never overwrites a row another request already settled (approved stays approved).
  const settled = await c.query<{ status: string }>(
    'select status from regil.allocation where invoice_id = $1 for update',
    [invoiceId],
  );
  if (settled.rows[0]?.status !== 'sending') {
    const cur = await c.query<{
      status: string;
      confirmation_number: string | null;
      printed_number: string | null;
      error_code: number | null;
      decision: string | null;
    }>(
      'select status, confirmation_number, printed_number, error_code, decision from regil.allocation where invoice_id = $1',
      [invoiceId],
    );
    const r = cur.rows[0];
    if (r?.status === 'approved')
      return {
        status: 'approved',
        confirmationNumber: r.confirmation_number as string,
        printed: r.printed_number as string,
        replayed: true,
      };
    if (r?.status === 'refused')
      return { status: 'refused', code: r.error_code ?? 460, options: REFUSAL_OPTIONS };
    return { status: 'decided', decision: r?.decision ?? 'unknown' };
  }
  let result: AllocationResult;
  switch (o.kind) {
    case 'approved':
      await set('approved', { n: o.confirmationNumber, p: o.printed });
      await c.query(
        "update ar.invoice set allocation_status = 'allocated', allocation_number = $3 where id = $1 and company_id = $2",
        [invoiceId, companyId, o.confirmationNumber],
      );
      result = {
        status: 'approved',
        confirmationNumber: o.confirmationNumber,
        printed: o.printed,
        replayed: false,
      };
      break;
    case 'refused':
      await set('refused', { code: o.code });
      await c.query(
        "update ar.invoice set allocation_status = 'refused' where id = $1 and company_id = $2",
        [invoiceId, companyId],
      );
      result = { status: 'refused', code: o.code, options: REFUSAL_OPTIONS };
      break;
    case 'already_decided':
      await set('decided', { code: 462 });
      result = { status: 'decided', decision: 'unknown' };
      break;
    case 'invalid':
      await set('invalid', {
        code: o.errors[0]?.code,
        error: o.errors.map((e) => `${e.code} ${e.message}`).join('; '),
      });
      // The invoice stays "pending" so it shows as needing attention; it is not "not required".
      result = { status: 'invalid', errors: o.errors };
      break;
    default:
      await set('error', { error: `${o.status} ${o.message}`.slice(0, 500) });
      result = {
        status: 'error',
        retryable: true,
        message: `the ITA did not answer (${o.status}); retry later with the same invoice`,
      };
  }
  await audit(c, who, companyId, 'regil.requestAllocation', invoiceId, result);
  return result;
}

/** Requests (or re-requests after a hearing) the allocation number of one invoice. */
export async function requestAllocation(
  pool: Pool,
  who: Who,
  companyId: string,
  invoiceId: string,
  force = false,
): Promise<AllocationResult> {
  const session = { principalId: who.userId, companyIds: who.companyIds };
  const prep = await withSession(pool, session, (c) =>
    prepare(c, who, companyId, invoiceId, force),
  );
  if ('status' in prep) return prep;
  const res = await transport()({
    url: prep.url,
    method: 'POST',
    headers: { authorization: `Bearer ${prep.token}` },
    json: prep.request,
  });
  const outcome = readApproval(res.status, res.body);
  return withSession(pool, session, (c) => record(c, who, companyId, invoiceId, outcome, res.body));
}

const DECISION_PATH = {
  cancel: 'Cancel',
  continue: 'Continue',
  hearing: 'FurtherObjection',
} as const;

/**
 * Reports the user's choice after a refusal (§7, §8). Cancel: the invoice must then be reversed
 * with a credit note; Continue: the invoice stands and must show "אין לנכות מס תשומות בגין חשבונית
 * זו"; Hearing: the dealer follows up at the ITA portal, then re-requests with the same invoice.
 */
export async function decideRefusal(
  pool: Pool,
  who: Who,
  companyId: string,
  invoiceId: string,
  decision: keyof typeof DECISION_PATH,
): Promise<AllocationResult> {
  const session = { principalId: who.userId, companyIds: who.companyIds };
  const prep = await withSession(pool, session, async (c) => {
    const a = await c.query<{ status: string; ita_invoice_id: string }>(
      'select status, ita_invoice_id from regil.allocation where invoice_id = $1 and company_id = $2 for update',
      [invoiceId, companyId],
    );
    if (a.rows[0]?.status !== 'refused')
      throw new AllocationError('only a refused allocation takes a decision');
    const s = await settingsOf(c, companyId);
    if (!s) throw new AllocationError('regulation pack is not configured');
    const user = await c.query<{ display_name: string }>(
      'select display_name from core.app_user where id = $1',
      [who.userId],
    );
    return {
      url: endpoints(s.environment).decision(DECISION_PATH[decision]),
      token: await accessToken(c, companyId),
      body: {
        invoice_id: a.rows[0].ita_invoice_id,
        vat_number: Number(s.vat_number),
        user_name: (user.rows[0]?.display_name ?? 'ERP4').slice(0, 25),
        accounting_software_number: Number(s.software_number),
      },
    };
  });
  const res = await transport()({
    url: prep.url,
    method: 'POST',
    headers: { authorization: `Bearer ${prep.token}` },
    json: prep.body,
  });
  if (res.status !== 200) {
    const msg = JSON.stringify(res.body).slice(0, 300);
    throw new AllocationError(`the ITA did not accept the decision (${res.status}): ${msg}`);
  }
  return withSession(pool, session, async (c) => {
    await c.query(
      "update regil.allocation set status = 'decided', decision = $2, response = $3, updated_at = now() where invoice_id = $1",
      [invoiceId, decision, JSON.stringify(res.body)],
    );
    const result: AllocationResult = { status: 'decided', decision };
    await audit(c, who, companyId, 'regil.decideRefusal', invoiceId, result);
    return result;
  });
}

/**
 * Reverse charge after a refusal (§8 option 3; buyer must be a licensed dealer and agree): ask the
 * ITA for a special number with Action 3 and VAT 0 under the same invoice id; then, in one
 * transaction, cancel the original with a full credit note and issue a zero-rated invoice that
 * carries the number. The buyer issues a self-invoice with that number and pays the VAT; the new
 * invoice must show "בגין חשבונית זו לקוח חייב לדווח חשבונית עצמית".
 */
export async function reverseCharge(
  pool: Pool,
  who: Who,
  companyId: string,
  invoiceId: string,
): Promise<AllocationResult & { newInvoiceId?: string }> {
  const session = { principalId: who.userId, companyIds: who.companyIds };
  const prep = await withSession(pool, session, async (c) => {
    const a = await c.query<{ status: string; request: Record<string, unknown> | null }>(
      'select status, request from regil.allocation where invoice_id = $1 and company_id = $2 for update',
      [invoiceId, companyId],
    );
    if (a.rows[0]?.status !== 'refused' || !a.rows[0].request)
      throw new AllocationError('only a refused allocation can move to reverse charge');
    const s = await settingsOf(c, companyId);
    if (!s) throw new AllocationError('regulation pack is not configured');
    const orig = a.rows[0].request;
    const net = Number(orig['payment_amount'] ?? 0);
    const items = ((orig['items'] as Record<string, unknown>[] | undefined) ?? []).map((l) => ({
      ...l,
      vat_amount: 0,
      vat_rate: 0,
    }));
    return {
      url: endpoints(s.environment).approval,
      token: await accessToken(c, companyId),
      body: { ...orig, Action: 3, vat_amount: 0, payment_amount_including_vat: net, items },
    };
  });
  const res = await transport()({
    url: prep.url,
    method: 'POST',
    headers: { authorization: `Bearer ${prep.token}` },
    json: prep.body,
  });
  const o = readApproval(res.status, res.body);
  if (o.kind !== 'approved') {
    const msg =
      o.kind === 'invalid' ? o.errors.map((e) => `${e.code} ${e.message}`).join('; ') : o.kind;
    throw new AllocationError(`the ITA did not approve the reverse charge (${msg})`);
  }
  return withSession(pool, session, async (c) => {
    const inv = await c.query<{
      customer_id: string;
      currency: string;
      rate: string;
      subtotal: string;
      doc_no: string;
      issue_date: string;
    }>(
      "select customer_id, currency, rate, subtotal, doc_no::text, to_char(issue_date, 'YYYY-MM-DD') as issue_date from ar.invoice where id = $1 and company_id = $2",
      [invoiceId, companyId],
    );
    const i = inv.rows[0];
    if (!i) throw new AllocationError('invoice not found');
    const lines = await c.query<{ description: string; quantity: string; unit_price: string }>(
      'select description, quantity, unit_price from ar.invoice_line where invoice_id = $1 order by line_no',
      [invoiceId],
    );
    const today = new Date().toISOString().slice(0, 10);
    const date = today < i.issue_date ? i.issue_date : today;
    await issueCreditNote(
      c,
      {
        companyId,
        invoiceId,
        issueDate: date,
        netAmount: i.subtotal,
        operationKey: `regil.rc.cn:${invoiceId}`,
        reason: 'Reverse charge after an ITA refusal',
      },
      who.userId,
    );
    const fresh = await issueInvoice(
      c,
      {
        companyId,
        customerId: i.customer_id,
        issueDate: date,
        currency: i.currency,
        ...(i.currency === 'ILS' ? {} : { rate: i.rate }),
        operationKey: `regil.rc.iv:${invoiceId}`,
        lines: lines.rows.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unitPrice: l.unit_price,
          taxCode: 'ZERO',
        })),
      },
      who.userId,
    );
    await c.query(
      "update ar.invoice set allocation_status = 'allocated', allocation_number = $3 where id = $1 and company_id = $2",
      [fresh.id, companyId, o.confirmationNumber],
    );
    await c.query(
      "update regil.allocation set status = 'decided', decision = 'reverse_charge', confirmation_number = $2, printed_number = $3, response = $4, updated_at = now() where invoice_id = $1",
      [invoiceId, o.confirmationNumber, o.printed, JSON.stringify(res.body)],
    );
    const result = {
      status: 'decided' as const,
      decision: 'reverse_charge',
      newInvoiceId: fresh.id,
    };
    await audit(c, who, companyId, 'regil.reverseCharge', invoiceId, result);
    return result;
  });
}
