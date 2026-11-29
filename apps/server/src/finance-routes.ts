import { z } from 'zod';
import { glDetail, profitAndLoss, trialBalance, balanceSheet } from '@erp4/ledger';
import {
  aging,
  createCustomer,
  customerInput,
  invoiceInput,
  issueCreditNote,
  creditNoteInput,
  issueInvoice,
  receiptInput,
  recordReceipt,
} from '@erp4/ar';
import {
  apAging,
  billInput,
  createVendor,
  payBills,
  paymentInput,
  recordBill,
  vendorInput,
} from '@erp4/ap';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';

export type { Actor, Deps } from './api-surface.ts';

const today = () => new Date().toISOString().slice(0, 10);
const asOfParams = z.object({ companyId: z.uuid(), asOf: z.iso.date().optional() });
const rangeParams = z.object({
  companyId: z.uuid(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

/**
 * Finance commands and reads (spec 6, 7.3). Every write goes through the command bus, so it is
 * validated, authorized for the company, idempotent and audited; the Idempotency-Key doubles as
 * the document's operation key. Everything here is in the catalog, so REST, OpenAPI and MCP see it.
 */
export function registerFinance(deps: Deps): void {
  defineCommand(deps, {
    name: 'ar.createCustomer',
    module: 'ar',
    summary: 'Create a customer (code, Hebrew and English names, currency, VAT id).',
    input: customerInput,
    operationKey: false,
    entity: 'ar.customer',
    handle: async (c, x) => ({ id: await createCustomer(c, x) }),
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });
  defineCommand(deps, {
    name: 'ar.issueInvoice',
    module: 'ar',
    summary: 'Issue a tax invoice; posts AR, sales and output VAT.',
    input: invoiceInput,
    operationKey: true,
    entity: 'ar.invoice',
    handle: (c, x, u) => issueInvoice(c, x, u),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo, total: r.total }),
  });
  defineCommand(deps, {
    name: 'ar.issueCreditNote',
    module: 'ar',
    summary: 'Issue a credit note against an invoice.',
    input: creditNoteInput,
    operationKey: true,
    entity: 'ar.invoice',
    handle: (c, x, u) => issueCreditNote(c, x, u),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo, total: r.total }),
  });
  defineCommand(deps, {
    name: 'ar.recordReceipt',
    module: 'ar',
    summary: 'Record a customer receipt and apply it to invoices.',
    input: receiptInput,
    operationKey: true,
    entity: 'ar.receipt',
    handle: (c, x, u) => recordReceipt(c, x, u),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo }),
  });
  defineCommand(deps, {
    name: 'ap.createVendor',
    module: 'ap',
    summary: 'Create a vendor with its withholding status.',
    input: vendorInput,
    operationKey: false,
    entity: 'ap.vendor',
    handle: async (c, x) => ({ id: await createVendor(c, x) }),
    recordId: (r) => r.id,
    after: (_r, x) => x,
  });
  defineCommand(deps, {
    name: 'ap.recordBill',
    module: 'ap',
    summary:
      'Record a vendor bill; input VAT is deductible only with an allocation number above the threshold.',
    input: billInput,
    operationKey: true,
    entity: 'ap.bill',
    handle: (c, x, u) => recordBill(c, x, u),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo, vatDeductible: r.vatDeductible }),
  });
  defineCommand(deps, {
    name: 'ap.payBills',
    module: 'ap',
    summary: 'Pay vendor bills, withholding tax at source where required.',
    input: paymentInput,
    operationKey: true,
    entity: 'ap.payment',
    handle: (c, x, u) => payBills(c, x, u),
    recordId: (r) => r.id,
    after: (r) => ({ docNo: r.docNo, withholding: r.withholding, source: r.withholdingSource }),
  });

  defineQuery(deps, {
    name: 'ledger.trialBalance',
    module: 'ledger',
    summary: 'Trial balance in functional currency as of a date.',
    path: '/v1/ledger/trial-balance',
    params: asOfParams,
    run: (c, p) => trialBalance(c, p.companyId, p.asOf ?? today()),
  });
  defineQuery(deps, {
    name: 'ledger.balanceSheet',
    module: 'ledger',
    summary: 'Balance sheet as of a date.',
    path: '/v1/ledger/balance-sheet',
    params: asOfParams,
    run: (c, p) => balanceSheet(c, p.companyId, p.asOf ?? today()),
  });
  defineQuery(deps, {
    name: 'ledger.profitAndLoss',
    module: 'ledger',
    summary: 'Profit and loss for a date range (default: year to date).',
    path: '/v1/ledger/profit-and-loss',
    params: rangeParams,
    run: (c, p) =>
      profitAndLoss(c, p.companyId, p.from ?? `${today().slice(0, 4)}-01-01`, p.to ?? today()),
  });
  defineQuery(deps, {
    name: 'ledger.glDetail',
    module: 'ledger',
    summary: 'General-ledger lines of one account for a date range.',
    path: '/v1/ledger/gl-detail',
    params: rangeParams.extend({ accountId: z.uuid() }),
    run: (c, p) =>
      glDetail(
        c,
        p.companyId,
        p.accountId,
        p.from ?? `${today().slice(0, 4)}-01-01`,
        p.to ?? today(),
      ),
  });
  defineQuery(deps, {
    name: 'ledger.accounts',
    module: 'ledger',
    summary: 'Chart of accounts (active accounts).',
    path: '/v1/ledger/accounts',
    run: async (c, p) =>
      (
        await c.query(
          'select id, code, name_he, name_en, type, currency from ledger.account where company_id = $1 and active order by code',
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'ar.aging',
    module: 'ar',
    summary: 'Open customer invoices and unapplied receipts by age.',
    path: '/v1/ar/aging',
    params: asOfParams,
    run: (c, p) => aging(c, p.companyId, p.asOf ?? today()),
  });
  defineQuery(deps, {
    name: 'ap.aging',
    module: 'ap',
    summary: 'Open vendor bills by age.',
    path: '/v1/ap/aging',
    params: asOfParams,
    run: (c, p) => apAging(c, p.companyId, p.asOf ?? today()),
  });
  defineQuery(deps, {
    name: 'ar.customers',
    module: 'ar',
    summary: 'Customers.',
    path: '/v1/ar/customers',
    run: async (c, p) =>
      (
        await c.query(
          'select id, code, name_he, name_en, vat_id, currency, terms_days from ar.customer where company_id = $1 order by code',
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'ar.invoices',
    module: 'ar',
    summary: 'Customer invoices and credit notes (latest 500).',
    path: '/v1/ar/invoices',
    run: async (c, p) =>
      (
        await c.query(
          "select id, doc_type, doc_no, customer_id, to_char(issue_date, 'YYYY-MM-DD') as issue_date, currency, subtotal, vat_amount, total, allocation_status, allocation_number from ar.invoice where company_id = $1 order by issue_date desc, doc_no desc limit 500",
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'ap.vendors',
    module: 'ap',
    summary: 'Vendors with withholding status.',
    path: '/v1/ap/vendors',
    run: async (c, p) =>
      (
        await c.query(
          'select id, code, name_he, name_en, currency, withholding_status from ap.vendor where company_id = $1 order by code',
          [p.companyId],
        )
      ).rows,
  });
  defineQuery(deps, {
    name: 'ap.bills',
    module: 'ap',
    summary: 'Vendor bills (latest 500).',
    path: '/v1/ap/bills',
    run: async (c, p) =>
      (
        await c.query(
          "select id, doc_no, vendor_id, vendor_invoice_no, to_char(bill_date, 'YYYY-MM-DD') as bill_date, currency, subtotal, vat_amount, total, vat_deductible, allocation_number from ap.bill where company_id = $1 order by bill_date desc, doc_no desc limit 500",
          [p.companyId],
        )
      ).rows,
  });
}
