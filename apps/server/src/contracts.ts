import type { PoolClient } from 'pg';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { issueInvoice } from '@erp4/ar';
import { EntityNotFound } from '@erp4/entities';
import { defineCommand, inCompany, runCommand, type Deps } from './api-surface.ts';

/**
 * Service contracts and subscriptions: fixed fees, seats (per user) and usage or credits, billed
 * per period into ordinary tax invoices (AR posts them, the regulation pack allocates numbers).
 * Rules: a period is billed once (unique per contract and period start, and the invoice's
 * operation key); billed usage never changes; usage reported twice with the same reference counts
 * once; a paused contract is not billed; nothing is billed after the contract ends.
 */

const qty = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 } as const;

export class ContractError extends Error {}

const lineInput = z.object({
  kind: z.enum(['fixed', 'per_seat', 'usage']),
  description: z.string().min(1).max(300),
  unitPrice: qty,
  quantity: qty.default('1'),
  includedUnits: qty.default('0'),
  overagePrice: qty.default('0'),
  taxCode: z.string().min(1).max(20).default('VAT'),
});
export const contractInput = z.object({
  companyId: z.uuid(),
  customerId: z.uuid(),
  name: z.string().min(1).max(200),
  startDate: z.iso.date(),
  endDate: z.iso.date().optional(),
  period: z.enum(['monthly', 'quarterly', 'yearly']).default('monthly'),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  lines: z.array(lineInput).min(1).max(100),
});

const addMonths = (d: string, n: number) => {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last));
  return t.toISOString().slice(0, 10);
};
const dayAfter = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
const dayBefore = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
};
const he = (d: string) => d.split('-').reverse().join('/');
/** Israel's calendar day: no invoice is dated in the future. */
export const ilToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
/** Period n of a contract starts n periods after its start date (no month-end drift). */
const periodStartOf = (start: string, months: number, n: number) => addMonths(start, months * n);

/** The spot rate from a currency to the company's functional currency, on or before a date. */
async function rateFor(
  c: PoolClient,
  companyId: string,
  currency: string,
  date: string,
): Promise<string | null> {
  const r = await c.query<{ fc: string; rate: string | null }>(
    `select co.functional_currency as fc,
            (select f.rate::text from ledger.fx_rate f
              where f.from_ccy = $2 and f.to_ccy = co.functional_currency and f.rate_type = 'spot' and f.rate_date <= $3
              order by f.rate_date desc limit 1) as rate
       from ledger.company_settings co where co.company_id = $1`,
    [companyId, currency, date],
  );
  const row = r.rows[0];
  if (!row || row.fc === currency) return null;
  return row.rate;
}

export async function billContract(
  c: PoolClient,
  x: { companyId: string; contractId: string; asOf: string; rate?: string | undefined },
  by: string,
): Promise<{
  billed: boolean;
  invoiceId?: string;
  periodStart: string;
  periodEnd: string;
  total: string;
}> {
  const k = (
    await c.query<{
      customer_id: string;
      name: string;
      end_date: string | null;
      period: keyof typeof PERIOD_MONTHS;
      currency: string;
      start_date: string;
      bill_index: number;
      closed: boolean;
      paused: boolean;
    }>(
      `select customer_id, name, to_char(end_date, 'YYYY-MM-DD') as end_date, period, currency,
              to_char(start_date, 'YYYY-MM-DD') as start_date, bill_index, closed, paused
         from sub.contract where id = $1 and company_id = $2 for update`,
      [x.contractId, x.companyId],
    )
  ).rows[0];
  if (!k) throw new EntityNotFound('contract not found');
  if (k.paused) throw new ContractError('the contract is paused');
  if (x.asOf > ilToday()) throw new ContractError('an invoice cannot be dated in the future');
  const months = PERIOD_MONTHS[k.period];
  const periodStart = periodStartOf(k.start_date, months, k.bill_index);
  const nextBill = periodStartOf(k.start_date, months, k.bill_index + 1);
  if (periodStart > x.asOf) throw new ContractError(`the next period starts on ${he(periodStart)}`);
  // After the end: one closing bill for usage of the last period, then the contract is closed.
  const closing = k.end_date !== null && periodStart > k.end_date;
  if (closing && k.closed) throw new ContractError('the contract has ended');
  let periodEnd = closing ? (k.end_date as string) : dayBefore(nextBill);
  if (k.end_date && periodEnd > k.end_date) periodEnd = k.end_date;
  const lines = (
    await c.query<{
      id: string;
      kind: 'fixed' | 'per_seat' | 'usage';
      description: string;
      unit_price: string;
      quantity: string;
      included_units: string;
      overage_price: string;
      tax_code: string;
    }>(
      'select id, kind, description, unit_price::text, quantity::text, included_units::text, overage_price::text, tax_code from sub.contract_line where contract_id = $1 order by line_no',
      [x.contractId],
    )
  ).rows;
  const range = `${he(periodStart)}–${he(periodEnd)}`;
  const inv: { description: string; quantity: string; unitPrice: string; taxCode: string }[] = [];
  const usageIds: string[] = [];
  let companyHe: boolean | undefined;
  for (const l of lines) {
    if (closing && l.kind !== 'usage') continue;
    if (l.kind === 'fixed' && Number(l.unit_price) > 0)
      inv.push({
        description: `${l.description} (${range})`,
        quantity: new Decimal(l.quantity).toFixed(),
        unitPrice: new Decimal(l.unit_price).toFixed(),
        taxCode: l.tax_code,
      });
    if (l.kind === 'per_seat' && Number(l.quantity) > 0 && Number(l.unit_price) > 0)
      inv.push({
        description: `${l.description} × ${new Decimal(l.quantity).toFixed()} (${range})`,
        quantity: new Decimal(l.quantity).toFixed(),
        unitPrice: new Decimal(l.unit_price).toFixed(),
        taxCode: l.tax_code,
      });
    if (l.kind === 'usage') {
      // The package fee (e.g. a credits plan) for this period, in advance.
      if (!closing && Number(l.unit_price) > 0)
        inv.push({
          description: `${l.description} (${range})`,
          quantity: '1',
          unitPrice: new Decimal(l.unit_price).toFixed(),
          taxCode: l.tax_code,
        });
      // Usage before this period, not yet billed: beyond the included units, at the overage price.
      const u = await c.query<{ id: string; quantity: string }>(
        'select id, quantity::text from sub.usage where line_id = $1 and invoice_id is null and usage_date < $2 for update',
        [l.id, closing ? dayAfter(k.end_date as string) : periodStart],
      );
      if (u.rows.length) {
        // The invoice line in the company's language: Hebrew for an Israeli company (as in spend.setup).
        companyHe ??=
          (
            await c.query<{ country: string }>('select country from core.company where id = $1', [
              x.companyId,
            ])
          ).rows[0]?.country === 'IL';
        const used = u.rows.reduce((s, r) => s.plus(r.quantity), new Decimal(0));
        const over = Decimal.max(0, used.minus(l.included_units));
        usageIds.push(...u.rows.map((r) => r.id));
        if (over.gt(0) && Number(l.overage_price) > 0)
          inv.push({
            description: companyHe
              ? `${l.description}: ${used.toFixed()} יחידות, ${new Decimal(l.included_units).toFixed()} כלולות`
              : `${l.description}: ${used.toFixed()} units, ${new Decimal(l.included_units).toFixed()} included`,
            quantity: over.toFixed(),
            unitPrice: new Decimal(l.overage_price).toFixed(),
            taxCode: l.tax_code,
          });
      }
    }
  }
  const advance = () =>
    closing
      ? c.query('update sub.contract set closed = true where id = $1', [x.contractId])
      : c.query(
          'update sub.contract set bill_index = bill_index + 1, next_bill_date = $2 where id = $1',
          [x.contractId, nextBill],
        );
  if (!inv.length) {
    await advance();
    return { billed: false, periodStart, periodEnd, total: '0' };
  }
  const issueDate = x.asOf < periodStart ? periodStart : x.asOf;
  const rate = x.rate ?? (await rateFor(c, x.companyId, k.currency, issueDate));
  // A foreign-currency contract needs that day's rate (Rates); without it, the invoice is refused.
  const doc = await issueInvoice(
    c,
    {
      companyId: x.companyId,
      customerId: k.customer_id,
      issueDate,
      currency: k.currency,
      ...(rate ? { rate } : {}),
      operationKey: closing ? `sub:${x.contractId}:final` : `sub:${x.contractId}:${periodStart}`,
      lines: inv,
    },
    by,
  );
  await c.query(
    'insert into sub.bill_run (company_id, contract_id, period_start, period_end, invoice_id, total, created_by) values ($1,$2,$3,$4,$5,$6,$7)',
    [x.companyId, x.contractId, periodStart, periodEnd, doc.id, doc.total, by],
  );
  if (usageIds.length)
    await c.query('update sub.usage set invoice_id = $2 where id = any ($1::uuid[])', [
      usageIds,
      doc.id,
    ]);
  await advance();
  return { billed: true, invoiceId: doc.id, periodStart, periodEnd, total: String(doc.total) };
}

export function registerContracts(deps: Deps): void {
  defineCommand(deps, {
    name: 'sub.createContract',
    module: 'sub',
    summary:
      'Create a service contract or subscription: fixed fees, seats (per user) and usage or credits, billed monthly, quarterly or yearly.',
    input: contractInput,
    operationKey: false,
    entity: 'sub.contract',
    handle: async (c, x, by) => {
      await c.query("select pg_advisory_xact_lock(hashtext('sub.contract:' || $1))", [x.companyId]);
      const cust = await c.query<{ currency: string }>(
        'select currency from ar.customer where id = $1 and company_id = $2',
        [x.customerId, x.companyId],
      );
      if (!cust.rows[0]) throw new EntityNotFound('customer not found');
      const no = await c.query<{ n: string }>(
        'select coalesce(max(doc_no), 0) + 1 as n from sub.contract where company_id = $1',
        [x.companyId],
      );
      const r = await c.query<{ id: string }>(
        `insert into sub.contract (company_id, doc_no, customer_id, name, start_date, end_date, period, currency, next_bill_date, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$5,$9) returning id`,
        [
          x.companyId,
          no.rows[0]?.n,
          x.customerId,
          x.name,
          x.startDate,
          x.endDate ?? null,
          x.period,
          x.currency ?? cust.rows[0].currency,
          by,
        ],
      );
      const id = r.rows[0]?.id as string;
      for (const [i, l] of x.lines.entries())
        await c.query(
          `insert into sub.contract_line (contract_id, company_id, line_no, kind, description, unit_price, quantity, included_units, overage_price, tax_code)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            id,
            x.companyId,
            i + 1,
            l.kind,
            l.description,
            l.unitPrice,
            l.quantity,
            l.includedUnits,
            l.overagePrice,
            l.taxCode,
          ],
        );
      return { id, docNo: Number(no.rows[0]?.n) };
    },
    recordId: (r) => r.id,
  });

  defineCommand(deps, {
    name: 'sub.setQuantity',
    module: 'sub',
    summary: 'Change seats (users) or the quantity of a contract line; counts from the next bill.',
    input: z.object({ companyId: z.uuid(), id: z.uuid(), quantity: qty }),
    operationKey: false,
    entity: 'sub.contract_line',
    handle: async (c, x) => {
      const r = await c.query(
        "update sub.contract_line set quantity = $3 where id = $1 and company_id = $2 and kind <> 'usage' returning id",
        [x.id, x.companyId, x.quantity],
      );
      if (!r.rowCount)
        throw new EntityNotFound('contract line not found (usage lines are counted, not set)');
      return { id: x.id };
    },
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });

  defineCommand(deps, {
    name: 'sub.recordUsage',
    module: 'sub',
    summary:
      'Report usage (units, credits, API calls) on a usage line; the same reference twice counts once. For SaaS and metered services, also over the API and MCP.',
    input: z.object({
      companyId: z.uuid(),
      lineId: z.uuid(),
      date: z.iso.date(),
      quantity: qty,
      reference: z.string().min(1).max(200),
    }),
    operationKey: false,
    entity: 'sub.usage',
    handle: async (c, x, by) => {
      const l = await c.query<{ kind: string; ended: boolean }>(
        `select l.kind, k.end_date is not null and $3::date > k.end_date as ended
           from sub.contract_line l join sub.contract k on k.id = l.contract_id where l.id = $1 and l.company_id = $2`,
        [x.lineId, x.companyId, x.date],
      );
      if (l.rows[0]?.kind !== 'usage') throw new ContractError('usage is reported on a usage line');
      if (l.rows[0].ended) throw new ContractError('the contract had ended on that date');
      const r = await c.query<{ id: string }>(
        `insert into sub.usage (company_id, line_id, usage_date, quantity, reference, created_by) values ($1,$2,$3,$4,$5,$6)
         on conflict (line_id, reference) do nothing returning id`,
        [x.companyId, x.lineId, x.date, x.quantity, x.reference, by],
      );
      return { id: r.rows[0]?.id ?? x.reference, duplicate: !r.rowCount };
    },
    recordId: (r) => r.id,
  });

  defineCommand(deps, {
    name: 'sub.setPaused',
    module: 'sub',
    summary: 'Pause or resume billing of a contract.',
    input: z.object({ companyId: z.uuid(), contractId: z.uuid(), paused: z.boolean() }),
    operationKey: false,
    entity: 'sub.contract',
    handle: async (c, x) => {
      const k = (
        await c.query<{
          start_date: string;
          period: keyof typeof PERIOD_MONTHS;
          bill_index: number;
          paused: boolean;
        }>(
          `select to_char(start_date, 'YYYY-MM-DD') as start_date, period, bill_index, paused
             from sub.contract where id = $1 and company_id = $2 for update`,
          [x.contractId, x.companyId],
        )
      ).rows[0];
      if (!k) throw new EntityNotFound('contract not found');
      let n = k.bill_index;
      // Resuming: periods that ended while paused are not billed; billing goes on from the
      // period that includes today.
      if (k.paused && !x.paused) {
        const months = PERIOD_MONTHS[k.period];
        const today = ilToday();
        while (periodStartOf(k.start_date, months, n + 1) <= today) n++;
      }
      await c.query(
        `update sub.contract set paused = $3, bill_index = $4, next_bill_date = $5 where id = $1 and company_id = $2`,
        [
          x.contractId,
          x.companyId,
          x.paused,
          n,
          periodStartOf(k.start_date, PERIOD_MONTHS[k.period], n),
        ],
      );
      return { id: x.contractId };
    },
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });

  defineCommand(deps, {
    name: 'sub.billContract',
    module: 'sub',
    summary:
      'Bill the next period of a contract (fees and seats in advance, usage beyond the included units in arrears) as a tax invoice.',
    input: z.object({
      companyId: z.uuid(),
      contractId: z.uuid(),
      asOf: z.iso.date(),
      rate: z
        .string()
        .regex(/^\d{1,10}(\.\d{1,10})?$/)
        .optional(),
    }),
    operationKey: false,
    entity: 'sub.bill_run',
    handle: (c, x, by) => billContract(c, x, by),
    recordId: (r) => r.invoiceId ?? r.periodStart,
  });

  // Every due contract, each in its own transaction: one failure does not stop the others.
  deps.catalog.addCommand({
    name: 'sub.billDue',
    module: 'sub',
    summary:
      'Bill every contract whose period is due. Run it daily: by hand, or from a scheduled Engini workflow with an API token.',
    input: z.object({ companyId: z.uuid(), asOf: z.iso.date() }),
    operationKey: false,
    execute: async (raw, body, key) => {
      const actor = raw as { userId: string; companyIds: string[] };
      const x = z.object({ companyId: z.uuid(), asOf: z.iso.date() }).parse(body);
      if (!inCompany(actor.companyIds, x.companyId))
        throw Object.assign(new Error('forbidden'), { statusCode: 403 });
      const { withSession } = await import('@erp4/kernel');
      const due = await withSession(
        deps.runtime,
        { principalId: actor.userId, companyIds: [x.companyId] },
        (c) =>
          c.query<{ id: string }>(
            `select k.id from sub.contract k where k.company_id = $1 and not k.paused and not k.closed and k.next_bill_date <= $2
             and (k.end_date is null or k.next_bill_date <= k.end_date
                  or exists (select 1 from sub.usage u join sub.contract_line l on l.id = u.line_id
                              where l.contract_id = k.id and u.invoice_id is null))
             order by k.doc_no`,
            [x.companyId, x.asOf],
          ),
      );
      const results: unknown[] = [];
      for (const k of due.rows) {
        try {
          const r = await runCommand(
            deps,
            actor as never,
            'sub.billContract',
            { companyId: x.companyId, contractId: k.id, asOf: x.asOf },
            `${key}:${k.id}`,
          );
          results.push({ contractId: k.id, ...((r as { result?: object }).result ?? {}) });
        } catch (err) {
          results.push({ contractId: k.id, error: (err as Error).message });
        }
      }
      const failed = results.filter((r) => (r as { error?: string }).error);
      if (failed.length)
        await withSession(
          deps.runtime,
          { principalId: actor.userId, companyIds: [x.companyId] },
          async (c) => {
            // The notice in the person's own language (core.app_user.locale).
            const locale = (
              await c.query<{ locale: string }>('select locale from core.app_user where id = $1', [
                actor.userId,
              ])
            ).rows[0]?.locale;
            const why = (failed[0] as { error: string }).error;
            const text =
              locale === 'he'
                ? `חיוב חוזים: ${failed.length} חוזים לא חויבו (${why})`
                : `Contract billing: ${failed.length} contracts were not billed (${why})`;
            await c.query(
              'insert into core.notification (company_id, user_id, text) values ($1,$2,$3)',
              [x.companyId, actor.userId, text.slice(0, 1000)],
            );
          },
        ).catch(() => undefined);
      return {
        replayed: false,
        result: { contracts: results.length, failed: failed.length, results },
      };
    },
  });
}
