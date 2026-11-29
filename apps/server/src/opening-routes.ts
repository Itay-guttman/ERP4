import {
  accountInput,
  createAccount,
  openYear,
  openingBalancesInput,
  postOpeningBalances,
  reverseOpeningBalances,
  reverseOpeningInput,
  trialBalance,
} from '@erp4/ledger';
import {
  issueOpeningInvoice,
  openingCreditInput,
  openingInvoiceInput,
  recordOpeningCredit,
} from '@erp4/ar';
import { openingBillInput, recordOpeningBill } from '@erp4/ap';
import { openingStock, openingStockInput, valuation } from '@erp4/inventory';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

/** Opening balances and the migration tie-out (T40). All in the catalog: REST, OpenAPI, MCP. */
export function registerOpening(deps: Deps): void {
  defineCommand(deps, {
    name: 'ledger.createAccount',
    module: 'ledger',
    summary: 'Add a GL account (code, Hebrew and English names, type).',
    input: accountInput,
    operationKey: false,
    entity: 'ledger.account',
    handle: (c, x) => createAccount(c, x),
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });
  defineCommand(deps, {
    name: 'ledger.openYear',
    module: 'ledger',
    summary:
      'Open the fiscal year right before the books start (its 12 monthly periods), for opening balances at its last day. Other years are refused; a year that exists is left as it is.',
    input: z.object({ companyId: z.uuid(), year: z.number().int().min(2000).max(2100) }),
    operationKey: false,
    entity: 'ledger.period',
    handle: async (c, x) => {
      // Only once, and only the year right before the books start (for opening balances at its
      // last day): a past year cannot be reopened, or chained back, for backdated postings.
      const r = await c.query<{ first: number | null; years: number; has: boolean }>(
        `select extract(year from min(starts_on))::int as first,
                count(distinct extract(year from starts_on))::int as years,
                count(*) filter (where extract(year from starts_on) = $2) = 12 as has
           from ledger.period where company_id = $1`,
        [x.companyId, x.year],
      );
      const { first, years, has } = r.rows[0] ?? { first: null, years: 0, has: false };
      if (has) return { year: x.year, added: 0 };
      if (first === null || years !== 1 || x.year !== first - 1)
        throw Object.assign(
          new Error(
            first !== null && years === 1
              ? `only the year before the books start (${first - 1}) can be opened, for opening balances`
              : 'the year before the books start is already open; other years cannot be opened',
          ),
          { statusCode: 422 },
        );
      return { year: x.year, added: await openYear(c, x.companyId, x.year) };
    },
    recordId: (r) => String(r.year),
    after: (r) => r,
  });
  defineCommand(deps, {
    name: 'ledger.openingBalances',
    module: 'ledger',
    summary:
      'Post opening balances from a trial balance (not control accounts: use opening invoices, bills and stock). The difference goes to 3990 opening clearing.',
    input: openingBalancesInput,
    operationKey: true,
    entity: 'ledger.journal_entry',
    handle: (c, x, by) => postOpeningBalances(c, x, by),
    recordId: (r) => r.entryId,
  });
  defineCommand(deps, {
    name: 'ledger.reverseOpeningBalances',
    module: 'ledger',
    summary: 'Reverse the opening entry, so a corrected trial balance can be posted.',
    input: reverseOpeningInput,
    operationKey: true,
    entity: 'ledger.journal_entry',
    handle: (c, x, by) => reverseOpeningBalances(c, x, by),
    recordId: (r) => r.entryId,
  });
  defineCommand(deps, {
    name: 'ar.openingCredit',
    module: 'ar',
    summary:
      "Bring a customer's open credit (unapplied receipt or advance) from the old system, to apply to invoices later.",
    input: openingCreditInput,
    operationKey: true,
    entity: 'ar.receipt',
    handle: (c, x, by) => recordOpeningCredit(c, x, by),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'ar.openingInvoice',
    module: 'ar',
    summary:
      'Bring an open customer invoice from the old system (Dr AR / Cr opening clearing; no sales or VAT again).',
    input: openingInvoiceInput,
    operationKey: true,
    entity: 'ar.invoice',
    handle: (c, x, by) => issueOpeningInvoice(c, x, by),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo, total: r.total }),
  });
  defineCommand(deps, {
    name: 'ap.openingBill',
    module: 'ap',
    summary:
      'Bring an open vendor bill from the old system (Dr opening clearing / Cr AP; no purchases or VAT again).',
    input: openingBillInput,
    operationKey: true,
    entity: 'ap.bill',
    handle: (c, x, by) => recordOpeningBill(c, x, by),
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'inv.openingStock',
    module: 'inv',
    summary:
      'Bring stock on hand from the old system at its cost (Dr inventory / Cr opening clearing).',
    input: openingStockInput,
    operationKey: true,
    entity: 'inv.move',
    handle: (c, x, by) => openingStock(c, x, by),
    recordId: (r) => r.moveId,
  });

  defineQuery(deps, {
    name: 'migration.tieOut',
    module: 'migration',
    summary:
      'Migration tie-out: opening clearing (should be 0), trial balance totals, AR/AP control vs. subledger, stock value vs. GL.',
    path: '/v1/migration/tie-out',
    run: async (c, p) => {
      const tb = await trialBalance(c, p.companyId, '2999-12-31');
      const rows = (tb as { rows: { code: string; balance: string }[] }).rows;
      const bal = (code: string) => new Decimal(rows.find((r) => r.code === code)?.balance ?? 0);
      const control = async (module: string) =>
        (
          await c.query<{ b: string | null }>(
            `select sum(l.debit_func - l.credit_func) as b from ledger.journal_line l join ledger.account a on a.id = l.account_id
              where a.company_id = $1 and a.is_control and a.control_module = $2`,
            [p.companyId, module],
          )
        ).rows[0]?.b ?? '0';
      // Subledgers in functional currency: what each open document still carries on the books.
      const sub = async (sql: string) =>
        new Decimal((await c.query<{ s: string | null }>(sql, [p.companyId])).rows[0]?.s ?? 0);
      const arSub = (
        await sub(
          `select coalesce(sum(i.total_func - coalesce((select sum(a.amount_func_at_invoice) from ar.allocation a where a.invoice_id = i.id), 0)), 0) as s
             from ar.invoice i where i.company_id = $1 and i.doc_type <> 'credit_note'`,
        )
      ).minus(
        await sub(
          `select coalesce(sum(r.unallocated_func - coalesce((select sum(a.amount_func_at_receipt) from ar.allocation a where a.receipt_id = r.id), 0)), 0) as s
             from ar.receipt r where r.company_id = $1`,
        ),
      );
      const apSub = await sub(
        `select coalesce(sum(b.total_func - coalesce((select sum(a.amount_func_at_bill) from ap.allocation a where a.bill_id = b.id), 0)), 0) as s
           from ap.bill b where b.company_id = $1`,
      );
      const inv = await valuation(c, p.companyId).catch(() => null);
      const arGl = new Decimal(await control('ar'));
      const apGl = new Decimal(await control('ap')).neg();
      return {
        openingClearing: bal('3990').toFixed(2),
        ar: {
          gl: arGl.toFixed(2),
          subledger: arSub.toFixed(2),
          difference: arGl.minus(arSub).toFixed(2),
        },
        ap: {
          gl: apGl.toFixed(2),
          subledger: apSub.toFixed(2),
          difference: apGl.minus(apSub).toFixed(2),
        },
        stock: inv ? { valuation: inv.total, gl: inv.glBalance, difference: inv.difference } : null,
      };
    },
  });
}
