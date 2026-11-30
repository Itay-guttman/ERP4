import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  checkCustom,
  checkPeople,
  EntityNotFound,
  type CustomFieldDef,
  type FieldDef,
} from '@erp4/entities';
import { deliver, invoiceDeliveries, SalesError } from '@erp4/sales';
import { receiveGoods } from '@erp4/purchasing';
import { setBom } from '@erp4/inventory';
import { defineCommand, defineQuery, type Deps } from './api-surface.ts';
import { printVariants } from './documents.ts';
import { DOC_TYPES } from './archive.ts';

/**
 * Document forms (Priority's form tree for the core documents). Each form is a read-only list of
 * a core table or document, with its columns typed for the screens. Children are found by
 * reference fields, so a customer opens its orders, invoices and receipts; an order opens its
 * lines and deliveries; a delivery opens its lines. Writes still go through the module commands
 * (validated, idempotent, audited); forms only describe how the screens show and enter them.
 */

type L = { he: string; en: string };
export interface FormField extends FieldDef {
  /** Computed or fixed after creation: never edited on the screen. */
  readonly?: boolean;
  /** The command input name when it differs from the column (e.g. name_he → nameHe). */
  input?: string;
  /** Asked when creating only (e.g. a customer's code and currency). */
  createOnly?: boolean;
  /** The tab name of this child screen under its parent, when it differs from the plural. */
  childLabel?: L;
}
export interface FormDef {
  name: string;
  module: string;
  label: L;
  plural: L;
  display: string;
  fields: FormField[];
  /** Base select; must return company_id and every field key. */
  sql: string;
  orderBy: string;
  create?: { command: string; lines?: { key: string; label: L; fields: FormField[] } };
  update?: { command: string };
  /** The table that holds `custom` for added columns. */
  customTable?: string;
  /** Has printable documents (GET /v1/print/<form>/<id>); filled from documents.ts. */
  print?: boolean;
  /** Row actions: a command whose input is built from the row (and today's date). */
  actions?: {
    key: string;
    label: L;
    command: string;
    /** command input ← row field */
    from: Record<string, string>;
    /** a date input the user confirms (defaults to today) */
    date?: string;
    /** shown only when the row's status is one of these */
    when?: { field: string; in: string[] };
    /** an exchange-rate input, asked when the row's currency is not the company's */
    rate?: string;
    /** fixed values the action always sends (e.g. paused: true) */
    fixed?: Record<string, unknown>;
  }[];
}

const l = (he: string, en: string): L => ({ he, en });
const text = (key: string, he: string, en: string, o: Partial<FormField> = {}): FormField => ({
  key,
  type: 'text',
  label: l(he, en),
  ...o,
});
const num = (key: string, he: string, en: string, o: Partial<FormField> = {}): FormField => ({
  key,
  type: 'number',
  label: l(he, en),
  ...o,
});
const money = (key: string, he: string, en: string, o: Partial<FormField> = {}): FormField => ({
  key,
  type: 'money',
  label: l(he, en),
  ...o,
});
const date = (key: string, he: string, en: string, o: Partial<FormField> = {}): FormField => ({
  key,
  type: 'date',
  label: l(he, en),
  ...o,
});
const ref = (
  key: string,
  target: string,
  he: string,
  en: string,
  o: Partial<FormField> = {},
): FormField => ({
  key,
  type: 'ref',
  ref: target,
  label: l(he, en),
  ...o,
});
const status = (
  key: string,
  he: string,
  en: string,
  options: [string, string, string][],
  o: Partial<FormField> = {},
): FormField => ({
  key,
  type: 'status',
  label: l(he, en),
  options: options.map(([value, h, e]) => ({ value, label: l(h, e) })),
  readonly: true,
  ...o,
});

const SO_STATUS: [string, string, string][] = [
  ['open', 'פתוחה', 'Open'],
  ['partial', 'סופקה חלקית', 'Partly delivered'],
  ['delivered', 'סופקה', 'Delivered'],
  ['invoiced', 'חויבה', 'Invoiced'],
  ['cancelled', 'מבוטלת', 'Cancelled'],
];
const PO_STATUS: [string, string, string][] = [
  ['open', 'פתוחה', 'Open'],
  ['partial', 'התקבלה חלקית', 'Partly received'],
  ['received', 'התקבלה', 'Received'],
  ['billed', 'חשבונית התקבלה', 'Billed'],
];
const PAY_STATUS: [string, string, string][] = [
  ['open', 'פתוחה', 'Open'],
  ['partial', 'שולמה חלקית', 'Partly paid'],
  ['paid', 'שולמה', 'Paid'],
];

const ACCOUNT_TYPES: [string, string, string][] = [
  ['asset', 'נכס', 'Asset'],
  ['liability', 'התחייבות', 'Liability'],
  ['equity', 'הון', 'Equity'],
  ['income', 'הכנסה', 'Income'],
  ['expense', 'הוצאה', 'Expense'],
];

/** The general ledger as screens: accounts open their lines; entries open their lines. */
const LEDGER_FORMS: FormDef[] = [
  {
    name: 'ledger.account',
    module: 'ledger',
    label: l('חשבון', 'Account'),
    plural: l('תוכנית חשבונות', 'Chart of accounts'),
    display: 'code',
    fields: [
      text('code', 'חשבון', 'Account', { required: true, createOnly: true }),
      text('name_he', 'שם', 'Name', { required: true, input: 'nameHe' }),
      text('name_en', 'שם באנגלית', 'English name', {
        required: true,
        input: 'nameEn',
        list: false,
      }),
      status('type', 'סוג', 'Type', ACCOUNT_TYPES, {
        readonly: false,
        required: true,
        createOnly: true,
      }),
      text('currency', 'מטבע', 'Currency', { readonly: true, list: false }),
      money('debit', 'חובה', 'Debit', { readonly: true }),
      money('credit', 'זכות', 'Credit', { readonly: true }),
      money('balance', 'יתרה', 'Balance', { readonly: true }),
    ],
    sql: `select a.id, a.company_id, a.code, a.name_he, a.name_en, a.type, a.currency,
                 coalesce(t.debit, 0)::numeric(20,2)::text as debit, coalesce(t.credit, 0)::numeric(20,2)::text as credit,
                 (coalesce(t.debit, 0) - coalesce(t.credit, 0))::numeric(20,2)::text as balance
            from ledger.account a
            left join lateral (select sum(jl.debit_func) as debit, sum(jl.credit_func) as credit
                                 from ledger.journal_line jl where jl.account_id = a.id) t on true
           where a.active or coalesce(t.debit, 0) <> 0 or coalesce(t.credit, 0) <> 0`,
    orderBy: 'code',
    create: { command: 'ledger.createAccount' },
  },
  {
    name: 'ledger.journal_entry',
    module: 'ledger',
    label: l('פקודת יומן', 'Journal entry'),
    plural: l('פקודות יומן', 'Journal entries'),
    display: 'entry_no',
    fields: [
      num('entry_no', 'פקודה', 'Entry', { readonly: true }),
      date('accounting_date', 'תאריך ערך', 'Date', { readonly: true }),
      status('source_module', 'מקור', 'Source', [
        ['ar', 'לקוחות', 'Receivables'],
        ['ap', 'ספקים', 'Payables'],
        ['inventory', 'מלאי', 'Inventory'],
        ['purchasing', 'רכש', 'Purchasing'],
        ['sales', 'מכירות', 'Sales'],
        ['bank', 'בנק', 'Bank'],
        ['ledger', 'הנהלת חשבונות', 'Ledger'],
        ['fa', 'רכוש קבוע', 'Fixed assets'],
      ]),
      text('source_doc_type', 'סוג מסמך', 'Document', { readonly: true }),
      text('memo', 'פרטים', 'Memo', { readonly: true }),
      money('total', 'סכום', 'Amount', { readonly: true }),
      text('reversed', 'בוטלה', 'Reversed', { readonly: true, list: false }),
    ],
    sql: `select e.id, e.company_id, e.entry_no, to_char(e.accounting_date, 'YYYY-MM-DD') as accounting_date,
                 e.source_module, e.source_doc_type, e.memo,
                 (select coalesce(sum(jl.debit_func), 0) from ledger.journal_line jl where jl.entry_id = e.id)::numeric(20,2)::text as total,
                 case when exists (select 1 from ledger.journal_entry r where r.reversal_of_id = e.id) then '✓' else '' end as reversed
            from ledger.journal_entry e`,
    orderBy: 'entry_no desc',
  },
  {
    name: 'ledger.journal_line',
    module: 'ledger',
    label: l('תנועה', 'Journal line'),
    plural: l('תנועות', 'Journal lines'),
    display: 'line_no',
    fields: [
      ref('entry_id', 'ledger.journal_entry', 'פקודה', 'Entry', { readonly: true }),
      num('line_no', 'שורה', 'Line', { readonly: true }),
      date('accounting_date', 'תאריך', 'Date', { readonly: true }),
      ref('account_id', 'ledger.account', 'חשבון', 'Account', { readonly: true }),
      money('debit', 'חובה', 'Debit', { readonly: true }),
      money('credit', 'זכות', 'Credit', { readonly: true }),
      text('txn_currency', 'מטבע', 'Currency', { readonly: true, list: false }),
      text('memo', 'פרטים', 'Memo', { readonly: true }),
    ],
    sql: `select jl.id, jl.company_id, jl.entry_id, jl.line_no, to_char(e.accounting_date, 'YYYY-MM-DD') as accounting_date,
                 jl.account_id, jl.debit_func::numeric(20,2)::text as debit, jl.credit_func::numeric(20,2)::text as credit,
                 jl.txn_currency, coalesce(jl.memo, e.memo) as memo
            from ledger.journal_line jl join ledger.journal_entry e on e.id = jl.entry_id`,
    orderBy: 'accounting_date desc, line_no',
  },
  // The archive of the previous system (archive.ts): read only, never posted.
  {
    name: 'arch.document',
    module: 'ledger',
    label: l('מסמך מהמערכת הקודמת', 'Document from previous system'),
    plural: l('ארכיון מסמכים', 'Document archive'),
    display: 'number',
    fields: [
      // The type by its unified-file code, named in the app's language (unknown codes show as is).
      status(
        'doc_type',
        'סוג מסמך',
        'Type',
        Object.entries(DOC_TYPES).map(([k, v]) => [k, v.he, v.en]),
      ),
      text('number', 'מספר', 'Number', { readonly: true }),
      date('doc_date', 'תאריך', 'Date', { readonly: true }),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', { readonly: true }),
      ref('vendor_id', 'ap.vendor', 'ספק', 'Vendor', { readonly: true, list: false }),
      text('party_name', 'שם במסמך', 'Name on document', { readonly: true }),
      text('vat_id', 'ח.פ / עוסק', 'VAT no.', { readonly: true, list: false }),
      text('currency', 'מטבע', 'Currency', { readonly: true, list: false }),
      money('amount_before_vat', 'לפני מע"מ', 'Before VAT', { readonly: true, list: false }),
      money('vat', 'מע"מ', 'VAT', { readonly: true, list: false }),
      money('total', 'סה"כ', 'Total', { readonly: true }),
      text('source', 'מערכת', 'System', { readonly: true, list: false }),
    ],
    sql: `select d.id, d.company_id, d.doc_type, coalesce(d.doc_type_name, d.doc_type) as doc_type_name, d.number,
                 to_char(d.doc_date, 'YYYY-MM-DD') as doc_date, d.customer_id, d.vendor_id, d.party_name, d.vat_id,
                 d.currency, d.amount_before_vat::numeric(20,2)::text as amount_before_vat,
                 d.vat::numeric(20,2)::text as vat, d.total::numeric(20,2)::text as total, d.source
            from arch.document d`,
    orderBy: 'doc_date desc nulls last, number desc',
  },
  {
    name: 'arch.document_line',
    module: 'ledger',
    label: l('שורת מסמך', 'Document line'),
    plural: l('שורות מסמך', 'Document lines'),
    display: 'description',
    fields: [
      ref('document_id', 'arch.document', 'מסמך', 'Document', { readonly: true }),
      num('line_no', 'שורה', 'Line', { readonly: true }),
      text('item_key', 'מק"ט', 'SKU', { readonly: true }),
      text('description', 'תיאור', 'Description', { readonly: true }),
      num('quantity', 'כמות', 'Quantity', { readonly: true }),
      money('unit_price', 'מחיר', 'Price', { readonly: true }),
      money('line_total', 'סה"כ', 'Total', { readonly: true }),
    ],
    sql: `select x.id, x.company_id, x.document_id, x.line_no, x.item_key, x.description, x.quantity::text as quantity,
                 x.unit_price::numeric(20,2)::text as unit_price, x.line_total::numeric(20,2)::text as line_total
            from arch.document_line x`,
    orderBy: 'line_no',
  },
  {
    name: 'arch.journal_line',
    module: 'ledger',
    label: l('תנועה מהמערכת הקודמת', 'Journal line from previous system'),
    plural: l('ארכיון תנועות יומן', 'Journal archive'),
    display: 'entry_no',
    fields: [
      text('entry_no', 'פקודה', 'Entry', { readonly: true }),
      num('line_no', 'שורה', 'Line', { readonly: true, list: false }),
      date('entry_date', 'תאריך', 'Date', { readonly: true }),
      date('value_date', 'תאריך ערך', 'Value date', { readonly: true, list: false }),
      text('account_key', 'חשבון', 'Account', { readonly: true }),
      ref('account_id', 'ledger.account', 'חשבון ב-ERP4', 'ERP4 account', {
        readonly: true,
        list: false,
      }),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', { readonly: true, list: false }),
      ref('vendor_id', 'ap.vendor', 'ספק', 'Vendor', { readonly: true, list: false }),
      money('debit', 'חובה', 'Debit', { readonly: true }),
      money('credit', 'זכות', 'Credit', { readonly: true }),
      text('currency', 'מטבע', 'Currency', { readonly: true, list: false }),
      text('reference', 'אסמכתא', 'Reference', { readonly: true }),
      text('details', 'פרטים', 'Details', { readonly: true }),
    ],
    sql: `select j.id, j.company_id, j.entry_no, j.line_no, to_char(j.entry_date, 'YYYY-MM-DD') as entry_date,
                 to_char(j.value_date, 'YYYY-MM-DD') as value_date, j.account_key, j.account_id, j.customer_id, j.vendor_id,
                 j.debit::numeric(20,2)::text as debit, j.credit::numeric(20,2)::text as credit, j.currency,
                 j.reference, j.details
            from arch.journal_line j`,
    orderBy: 'entry_date desc nulls last, entry_no desc, line_no',
  },
];

const CONTRACT_STATUS: [string, string, string][] = [
  ['active', 'פעיל', 'Active'],
  ['paused', 'מושהה', 'Paused'],
  ['ended', 'הסתיים', 'Ended'],
];

/** Service contracts and subscriptions (contracts.ts): contract → lines → usage; billing runs. */
const CONTRACT_FORMS: FormDef[] = [
  {
    name: 'sub.contract',
    module: 'sub',
    label: l('חוזה', 'Contract'),
    plural: l('חוזים ומנויים', 'Contracts & subscriptions'),
    display: 'name',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', {
        required: true,
        input: 'customerId',
      }),
      text('name', 'שם החוזה', 'Contract', { required: true }),
      date('start_date', 'מתאריך', 'From', { required: true, input: 'startDate' }),
      date('end_date', 'עד תאריך', 'Until', { input: 'endDate', list: false }),
      status(
        'period',
        'חיוב',
        'Billing',
        [
          ['monthly', 'חודשי', 'Monthly'],
          ['quarterly', 'רבעוני', 'Quarterly'],
          ['yearly', 'שנתי', 'Yearly'],
        ],
        { readonly: false, required: true },
      ),
      text('currency', 'מטבע', 'Currency', { readonly: true, list: false }),
      money('period_value', 'סכום קבוע לתקופה', 'Fixed per period', { readonly: true }),
      date('next_bill_date', 'החיוב הבא', 'Next bill', { readonly: true }),
      status('status', 'סטטוס', 'Status', CONTRACT_STATUS),
    ],
    sql: `select k.id, k.company_id, k.doc_no, k.customer_id, k.name, to_char(k.start_date, 'YYYY-MM-DD') as start_date,
                 to_char(k.end_date, 'YYYY-MM-DD') as end_date, k.period, k.currency,
                 to_char(k.next_bill_date, 'YYYY-MM-DD') as next_bill_date, k.custom,
                 (select coalesce(sum(l.quantity * l.unit_price), 0) from sub.contract_line l
                   where l.contract_id = k.id and l.kind in ('fixed', 'per_seat')
                      or (l.contract_id = k.id and l.kind = 'usage'))::numeric(20,2)::text as period_value,
                 case when k.end_date is not null and k.end_date < current_date then 'ended'
                      when k.paused then 'paused' else 'active' end as status
            from sub.contract k`,
    orderBy: 'doc_no desc',
    create: {
      command: 'sub.createContract',
      lines: {
        key: 'lines',
        label: l('שורות החוזה', 'Contract lines'),
        fields: [
          status(
            'kind',
            'סוג',
            'Kind',
            [
              ['fixed', 'סכום קבוע', 'Fixed fee'],
              ['per_seat', 'לפי משתמש', 'Per user (seat)'],
              ['usage', 'לפי צריכה / קרדיטים', 'Usage / credits'],
            ],
            { readonly: false, required: true },
          ),
          text('description', 'תיאור', 'Description', { required: true }),
          money(
            'unitPrice',
            'מחיר (לתקופה / למשתמש / לחבילה)',
            'Price (per period / user / plan)',
            { required: true },
          ),
          num('quantity', 'כמות / משתמשים', 'Qty / users'),
          num('includedUnits', 'יחידות כלולות', 'Included units'),
          money('overagePrice', 'מחיר ליחידה נוספת', 'Price per extra unit'),
        ],
      },
    },
    customTable: 'sub.contract',
    actions: [
      {
        key: 'bill',
        label: l('חייב את התקופה הבאה', 'Bill the next period'),
        command: 'sub.billContract',
        from: { contractId: 'id' },
        date: 'asOf',
        rate: 'rate',
        when: { field: 'status', in: ['active'] },
      },
      {
        key: 'pause',
        label: l('השהה חיוב', 'Pause billing'),
        command: 'sub.setPaused',
        from: { contractId: 'id' },
        fixed: { paused: true },
        when: { field: 'status', in: ['active'] },
      },
      {
        key: 'resume',
        label: l('חדש חיוב', 'Resume billing'),
        command: 'sub.setPaused',
        from: { contractId: 'id' },
        fixed: { paused: false },
        when: { field: 'status', in: ['paused'] },
      },
    ],
  },
  {
    name: 'sub.contract_line',
    module: 'sub',
    label: l('שורת חוזה', 'Contract line'),
    plural: l('שורות חוזה', 'Contract lines'),
    display: 'description',
    fields: [
      ref('contract_id', 'sub.contract', 'חוזה', 'Contract', { readonly: true }),
      num('line_no', 'שורה', 'Line', { readonly: true }),
      status('kind', 'סוג', 'Kind', [
        ['fixed', 'סכום קבוע', 'Fixed fee'],
        ['per_seat', 'לפי משתמש', 'Per user'],
        ['usage', 'לפי צריכה', 'Usage'],
      ]),
      text('description', 'תיאור', 'Description', { readonly: true }),
      money('unit_price', 'מחיר', 'Price', { readonly: true }),
      num('quantity', 'כמות / משתמשים', 'Qty / users', { required: true }),
      num('included_units', 'כלולות', 'Included', { readonly: true }),
      money('overage_price', 'ליחידה נוספת', 'Extra unit', { readonly: true }),
      num('unbilled_usage', 'צריכה שלא חויבה', 'Unbilled usage', { readonly: true }),
    ],
    sql: `select l.id, l.company_id, l.contract_id, l.line_no, l.kind, l.description, l.unit_price::text as unit_price,
                 l.quantity::text as quantity, l.included_units::text as included_units, l.overage_price::text as overage_price,
                 (select coalesce(sum(u.quantity), 0) from sub.usage u where u.line_id = l.id and u.invoice_id is null)::text as unbilled_usage
            from sub.contract_line l`,
    orderBy: 'line_no',
    update: { command: 'sub.setQuantity' },
  },
  {
    name: 'sub.usage',
    module: 'sub',
    label: l('דיווח צריכה', 'Usage'),
    plural: l('צריכה', 'Usage'),
    display: 'reference',
    fields: [
      ref('line_id', 'sub.contract_line', 'שורת חוזה', 'Contract line', {
        readonly: true,
        input: 'lineId',
      }),
      date('usage_date', 'תאריך', 'Date', { required: true, input: 'date' }),
      num('quantity', 'כמות', 'Quantity', { required: true }),
      text('reference', 'אסמכתא', 'Reference', { required: true }),
      ref('invoice_id', 'ar.invoice', 'חויב בחשבונית', 'Billed on', { readonly: true }),
    ],
    sql: `select u.id, u.company_id, u.line_id, to_char(u.usage_date, 'YYYY-MM-DD') as usage_date, u.quantity::text as quantity,
                 u.reference, u.invoice_id from sub.usage u`,
    orderBy: 'usage_date desc',
    create: { command: 'sub.recordUsage' },
  },
  {
    name: 'sub.bill_run',
    module: 'sub',
    label: l('חיוב תקופתי', 'Billing run'),
    plural: l('חיובים תקופתיים', 'Billing runs'),
    display: 'period_start',
    fields: [
      ref('contract_id', 'sub.contract', 'חוזה', 'Contract', { readonly: true }),
      date('period_start', 'מתאריך', 'From', { readonly: true }),
      date('period_end', 'עד', 'To', { readonly: true }),
      ref('invoice_id', 'ar.invoice', 'חשבונית', 'Invoice', { readonly: true }),
      money('total', 'סכום', 'Total', { readonly: true }),
    ],
    sql: `select b.id, b.company_id, b.contract_id, to_char(b.period_start, 'YYYY-MM-DD') as period_start,
                 to_char(b.period_end, 'YYYY-MM-DD') as period_end, b.invoice_id, b.total::numeric(20,2)::text as total
            from sub.bill_run b`,
    orderBy: 'period_start desc',
  },
];

export const FORMS: FormDef[] = [
  {
    name: 'ar.customer',
    module: 'sales',
    label: l('לקוח', 'Customer'),
    plural: l('לקוחות', 'Customers'),
    display: 'name_he',
    fields: [
      text('code', 'מספר לקוח', 'Customer no.', { required: true, createOnly: true }),
      text('name_he', 'שם', 'Name', { required: true, input: 'nameHe' }),
      text('name_en', 'שם באנגלית', 'English name', {
        required: true,
        input: 'nameEn',
        list: false,
      }),
      text('vat_id', 'ח.פ / עוסק', 'VAT no.', { input: 'vatId' }),
      {
        key: 'phone',
        type: 'phone',
        label: l('טלפון נייד', 'Mobile'),
        list: false,
      },
      { key: 'email', type: 'email', label: l('דוא"ל', 'E-mail'), list: false },
      text('address', 'כתובת', 'Address', { list: false }),
      text('currency', 'מטבע', 'Currency', { required: true, createOnly: true }),
      num('terms_days', 'תנאי תשלום (ימים)', 'Terms (days)', { input: 'termsDays', list: false }),
      money('credit_limit', 'מסגרת אשראי', 'Credit limit', { input: 'creditLimit', list: false }),
      {
        key: 'is_licensed_dealer',
        type: 'bool',
        label: l('עוסק מורשה', 'Licensed dealer'),
        input: 'isLicensedDealer',
        list: false,
      },
      money('balance', 'יתרה פתוחה (במטבע הלקוח)', 'Open balance (customer currency)', {
        readonly: true,
      }),
    ],
    sql: `select c.id, c.company_id, c.code, c.name_he, c.name_en, c.vat_id, c.currency, c.terms_days,
                 c.credit_limit::numeric(20,2)::text as credit_limit, c.phone, c.email, c.address, c.is_licensed_dealer, c.custom, c.created_at,
                 -- In the customer's currency: signed invoice totals less receipts.
                 ((select coalesce(sum(i.total * case when i.doc_type = 'credit_note' then -1 else 1 end), 0)
                     from ar.invoice i where i.customer_id = c.id)
                  - coalesce((select sum(r.amount) from ar.receipt r where r.customer_id = c.id), 0))::numeric(20,2)::text as balance
            from ar.customer c`,
    orderBy: 'code',
    create: { command: 'ar.createCustomer' },
    update: { command: 'ar.updateCustomer' },
    customTable: 'ar.customer',
  },
  {
    name: 'ap.vendor',
    module: 'purch',
    label: l('ספק', 'Vendor'),
    plural: l('ספקים', 'Vendors'),
    display: 'name_he',
    fields: [
      text('code', 'מספר ספק', 'Vendor no.', { required: true, createOnly: true }),
      text('name_he', 'שם', 'Name', { required: true, input: 'nameHe' }),
      text('name_en', 'שם באנגלית', 'English name', {
        required: true,
        input: 'nameEn',
        list: false,
      }),
      text('vat_id', 'ח.פ / עוסק', 'VAT no.', { input: 'vatId' }),
      { key: 'phone', type: 'phone', label: l('טלפון', 'Phone'), list: false },
      { key: 'email', type: 'email', label: l('דוא"ל', 'E-mail'), list: false },
      text('address', 'כתובת', 'Address', { list: false }),
      text('currency', 'מטבע', 'Currency', { required: true, createOnly: true }),
      num('terms_days', 'תנאי תשלום (ימים)', 'Terms (days)', { input: 'termsDays', list: false }),
      status(
        'withholding_status',
        'ניכוי במקור',
        'Withholding',
        [
          ['subject', 'חייב בניכוי', 'Withhold'],
          ['certificate', 'אישור ניכוי', 'Certificate'],
          ['exempt', 'פטור', 'Exempt'],
        ],
        { readonly: false, required: true, input: 'withholdingStatus' },
      ),
      money('balance', 'יתרה לתשלום (במטבע הספק)', 'Balance due (vendor currency)', {
        readonly: true,
      }),
      {
        key: 'withholding_rate',
        type: 'number',
        label: l('שיעור ניכוי %', 'Withholding %'),
        input: 'withholdingRate',
        list: false,
      },
      date('withholding_valid_until', 'אישור ניכוי בתוקף עד', 'Certificate valid until', {
        input: 'withholdingValidUntil',
        list: false,
      }),
    ],
    sql: `select v.id, v.company_id, v.code, v.name_he, v.name_en, v.vat_id, v.currency, v.terms_days,
                 v.withholding_status, v.withholding_rate::text as withholding_rate,
                 to_char(v.withholding_valid_until, 'YYYY-MM-DD') as withholding_valid_until, v.phone, v.email, v.address, v.custom, v.created_at,
                 -- In the vendor's currency: bills less payments (gross, withholding included).
                 ((select coalesce(sum(b.total), 0) from ap.bill b where b.vendor_id = v.id)
                  - coalesce((select sum(p.gross) from ap.payment p where p.vendor_id = v.id), 0))::numeric(20,2)::text as balance
            from ap.vendor v`,
    orderBy: 'code',
    create: { command: 'ap.createVendor' },
    update: { command: 'ap.updateVendor' },
    customTable: 'ap.vendor',
  },
  {
    name: 'inv.item',
    module: 'inv',
    label: l('פריט', 'Item'),
    plural: l('פריטים', 'Items'),
    display: 'name_he',
    fields: [
      text('sku', 'מק"ט', 'SKU', { required: true, createOnly: true }),
      text('name_he', 'תיאור', 'Description', { required: true, input: 'nameHe' }),
      text('name_en', 'תיאור באנגלית', 'English description', {
        required: true,
        input: 'nameEn',
        list: false,
      }),
      status(
        'kind',
        'סוג',
        'Kind',
        [
          ['stock', 'מלאי', 'Stock'],
          ['service', 'שירות', 'Service'],
          ['kit', 'ערכה', 'Kit'],
        ],
        { readonly: false, createOnly: true, required: true },
      ),
      text('uom', 'יחידה', 'Unit', { list: false }),
      money('sale_price', 'מחיר מכירה', 'Sale price', { input: 'salePrice' }),
      money('purchase_price', 'מחיר קנייה', 'Purchase price', {
        input: 'purchasePrice',
        list: false,
      }),
      num('on_hand', 'במלאי', 'On hand', { readonly: true }),
    ],
    sql: `select i.id, i.company_id, i.sku, i.name_he, i.name_en, i.kind, i.uom, i.custom, i.created_at,
                 i.sale_price::text as sale_price, i.purchase_price::text as purchase_price,
                 (select coalesce(sum(p.qty), 0) from inv.position p where p.item_id = i.id)::text as on_hand
            from inv.item i`,
    orderBy: 'sku',
    create: { command: 'inv.createItem' },
    update: { command: 'inv.updateItem' },
    customTable: 'inv.item',
  },
  {
    name: 'inv.bom_line',
    module: 'inv',
    label: l('רכיב', 'Component'),
    plural: l('רכיבים', 'Components'),
    display: 'component_item_id',
    fields: [
      ref('kit_item_id', 'inv.item', 'ערכה', 'Kit', {
        readonly: true,
        input: 'kitItemId',
        childLabel: l('עץ מוצר (רכיבים)', 'Bill of materials'),
      }),
      ref('component_item_id', 'inv.item', 'רכיב', 'Component', {
        required: true,
        input: 'componentItemId',
        childLabel: l('נמצא בערכות', 'Used in kits'),
      }),
      num('qty_per', 'כמות ליחידה', 'Qty per kit', { required: true, input: 'qtyPer' }),
      money('unit_cost', 'עלות ממוצעת', 'Average cost', { readonly: true }),
    ],
    sql: `select b.kit_item_id || ':' || b.component_item_id as id, b.company_id, b.kit_item_id, b.component_item_id,
                 b.qty_per::text as qty_per,
                 (select case when sum(p.qty) > 0 then sum(p.value) / sum(p.qty) end from inv.position p
                   where p.item_id = b.component_item_id)::numeric(20,2)::text as unit_cost
            from inv.bom_line b`,
    orderBy: 'component_item_id',
    create: { command: 'inv.addComponent' },
  },
  {
    name: 'inv.warehouse',
    module: 'inv',
    label: l('מחסן', 'Warehouse'),
    plural: l('מחסנים', 'Warehouses'),
    display: 'name_he',
    fields: [
      text('code', 'קוד', 'Code', { required: true, createOnly: true }),
      text('name_he', 'שם', 'Name', { required: true, input: 'nameHe' }),
      text('name_en', 'שם באנגלית', 'English name', {
        required: true,
        input: 'nameEn',
        list: false,
      }),
    ],
    sql: 'select id, company_id, code, name_he, name_en, custom from inv.warehouse',
    orderBy: 'code',
    create: { command: 'inv.createWarehouse' },
    update: { command: 'inv.updateWarehouse' },
    customTable: 'inv.warehouse',
  },
  {
    name: 'inv.position',
    module: 'inv',
    label: l('יתרת מלאי', 'Stock position'),
    plural: l('יתרות מלאי', 'Stock on hand'),
    display: 'item_id',
    fields: [
      ref('item_id', 'inv.item', 'פריט', 'Item', { readonly: true }),
      ref('warehouse_id', 'inv.warehouse', 'מחסן', 'Warehouse', { readonly: true }),
      num('qty', 'כמות', 'Qty', { readonly: true }),
      money('value', 'שווי', 'Value', { readonly: true }),
    ],
    sql: `select item_id || ':' || warehouse_id as id, company_id, item_id, warehouse_id, qty::text as qty,
                 value::numeric(20,2)::text as value from inv.position where qty <> 0`,
    orderBy: 'item_id',
  },
  {
    name: 'sales.so',
    module: 'sales',
    label: l('הזמנת לקוח', 'Sales order'),
    plural: l('הזמנות לקוח', 'Sales orders'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר הזמנה', 'Order no.', { readonly: true }),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', {
        required: true,
        input: 'customerId',
      }),
      date('so_date', 'תאריך', 'Date', { required: true, input: 'soDate' }),
      text('currency', 'מטבע', 'Currency', { readonly: true }),
      money('total', 'סכום לפני מע"מ', 'Net total', { readonly: true }),
      status('status', 'סטטוס', 'Status', SO_STATUS),
    ],
    sql: `select s.id, s.company_id, s.doc_no, s.customer_id, to_char(s.so_date, 'YYYY-MM-DD') as so_date, s.currency, s.custom,
                 t.total::numeric(20,2)::text as total,
                 case when t.delivered > t.invoiced then 'yes' else 'no' end as to_invoice,
                 case when s.cancelled_at is not null then 'cancelled'
                      when t.invoiced >= t.qty then 'invoiced'
                      when t.delivered >= t.qty then 'delivered'
                      when t.delivered > 0 then 'partial' else 'open' end as status
            from sales.so s
            cross join lateral (
              select coalesce(sum(l.qty * l.unit_price), 0) as total, coalesce(sum(l.qty), 0) as qty,
                     coalesce(sum((select coalesce(sum(d.qty), 0) from sales.delivery_line d where d.so_line_id = l.id)), 0) as delivered,
                     coalesce(sum((select coalesce(sum(k.qty), 0) from sales.invoice_link k where k.so_line_id = l.id)), 0) as invoiced
                from sales.so_line l where l.so_id = s.id) t`,
    orderBy: 'doc_no desc',
    create: {
      command: 'sales.createSO',
      lines: {
        key: 'lines',
        label: l('שורות', 'Lines'),
        fields: [
          ref('itemId', 'inv.item', 'פריט', 'Item', { required: true }),
          ref('warehouseId', 'inv.warehouse', 'מחסן', 'Warehouse', { required: true }),
          num('qty', 'כמות', 'Qty', { required: true }),
          money('unitPrice', 'מחיר', 'Price', { required: true }),
        ],
      },
    },
    customTable: 'sales.so',
    print: true,
    actions: [
      {
        key: 'deliver',
        label: l('ספק את כל הפתוח', 'Deliver all open'),
        command: 'sales.deliverOpen',
        from: { soId: 'id' },
        date: 'deliveryDate',
        when: { field: 'status', in: ['open', 'partial'] },
      },
      {
        key: 'invoice',
        label: l('חייב את כל המסופק', 'Invoice all delivered'),
        command: 'sales.invoiceOpen',
        from: { soId: 'id' },
        date: 'issueDate',
        rate: 'rate',
        when: { field: 'to_invoice', in: ['yes'] },
      },
      {
        key: 'cancel',
        label: l('בטל הזמנה', 'Cancel order'),
        command: 'sales.cancelSO',
        from: { soId: 'id' },
        when: { field: 'status', in: ['open'] },
      },
    ],
  },
  {
    name: 'sales.so_line',
    module: 'sales',
    label: l('שורת הזמנה', 'Order line'),
    plural: l('שורות הזמנה', 'Order lines'),
    display: 'line_no',
    fields: [
      num('line_no', 'שורה', 'Line', { readonly: true }),
      ref('so_id', 'sales.so', 'הזמנה', 'Order', { readonly: true }),
      ref('item_id', 'inv.item', 'פריט', 'Item', { readonly: true }),
      ref('warehouse_id', 'inv.warehouse', 'מחסן', 'Warehouse', { readonly: true }),
      num('qty', 'כמות', 'Qty', { readonly: true }),
      money('unit_price', 'מחיר', 'Price', { readonly: true }),
      num('delivered', 'סופק', 'Delivered', { readonly: true }),
      num('invoiced', 'חויב', 'Invoiced', { readonly: true }),
    ],
    sql: `select l.id, l.company_id, l.line_no, l.so_id, l.item_id, l.warehouse_id, l.qty::text as qty, l.unit_price::text as unit_price,
                 (select coalesce(sum(d.qty), 0) from sales.delivery_line d where d.so_line_id = l.id)::text as delivered,
                 (select coalesce(sum(k.qty), 0) from sales.invoice_link k where k.so_line_id = l.id)::text as invoiced
            from sales.so_line l`,
    orderBy: 'line_no',
  },
  {
    name: 'sales.delivery',
    module: 'sales',
    label: l('תעודת משלוח', 'Delivery note'),
    plural: l('תעודות משלוח', 'Delivery notes'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      ref('so_id', 'sales.so', 'הזמנה', 'Order', { readonly: true }),
      date('delivery_date', 'תאריך', 'Date', { readonly: true }),
      money('cost', 'עלות', 'Cost', { readonly: true }),
    ],
    print: true,
    sql: `select d.id, d.company_id, d.doc_no, d.so_id, to_char(d.delivery_date, 'YYYY-MM-DD') as delivery_date,
                 (select coalesce(sum(x.cost_func), 0) from sales.delivery_line x where x.delivery_id = d.id)::numeric(20,2)::text as cost
            from sales.delivery d`,
    orderBy: 'doc_no desc',
  },
  {
    name: 'sales.delivery_line',
    module: 'sales',
    label: l('שורת משלוח', 'Delivery line'),
    plural: l('שורות משלוח', 'Delivery lines'),
    display: 'qty',
    fields: [
      ref('delivery_id', 'sales.delivery', 'תעודה', 'Delivery', { readonly: true }),
      ref('so_line_id', 'sales.so_line', 'שורת הזמנה', 'Order line', { readonly: true }),
      ref('item_id', 'inv.item', 'פריט', 'Item', { readonly: true }),
      num('qty', 'כמות', 'Qty', { readonly: true }),
      money('cost', 'עלות', 'Cost', { readonly: true }),
    ],
    sql: `select x.id, x.company_id, x.delivery_id, x.so_line_id, l.item_id, x.qty::text as qty, x.cost_func::numeric(20,2)::text as cost
            from sales.delivery_line x join sales.so_line l on l.id = x.so_line_id`,
    orderBy: 'id',
  },
  {
    name: 'ar.invoice',
    module: 'sales',
    label: l('חשבונית', 'Invoice'),
    plural: l('חשבוניות', 'Invoices'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      status('doc_type', 'סוג', 'Type', [
        ['tax_invoice', 'חשבונית מס', 'Tax invoice'],
        ['credit_note', 'זיכוי', 'Credit note'],
        ['opening', 'פתיחה', 'Opening'],
      ]),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', {
        required: true,
        input: 'customerId',
      }),
      date('issue_date', 'תאריך', 'Date', { required: true, input: 'issueDate' }),
      text('currency', 'מטבע', 'Currency', { required: true, createOnly: true }),
      money('total', 'סה"כ כולל מע"מ', 'Total', { readonly: true }),
      money('open', 'יתרה', 'Open', { readonly: true }),
      status('pay_status', 'תשלום', 'Payment', PAY_STATUS),
      text('allocation_number', 'מספר הקצאה', 'Allocation no.', { readonly: true, list: false }),
    ],
    sql: `select i.id, i.company_id, i.doc_no, i.doc_type, i.customer_id, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date,
                 i.currency, i.total::text as total, i.allocation_number,
                 (i.total - coalesce((select sum(a.amount) from ar.allocation a
                                        where (i.doc_type = 'credit_note' and a.credit_note_id = i.id)
                                           or (i.doc_type <> 'credit_note' and a.invoice_id = i.id)), 0))::text as open,
                 case when i.doc_type = 'credit_note' then null
                      when i.total - coalesce((select sum(a.amount) from ar.allocation a where a.invoice_id = i.id), 0) <= 0 then 'paid'
                      when exists (select 1 from ar.allocation a where a.invoice_id = i.id) then 'partial' else 'open' end as pay_status
            from ar.invoice i`,
    orderBy: 'doc_no desc',
    print: true,
    create: {
      command: 'ar.issueInvoice',
      lines: {
        key: 'lines',
        label: l('שורות', 'Lines'),
        fields: [
          text('description', 'תיאור', 'Description', { required: true }),
          num('quantity', 'כמות', 'Qty', { required: true }),
          money('unitPrice', 'מחיר', 'Price', { required: true }),
          status(
            'taxCode',
            'מע"מ',
            'VAT',
            [
              ['VAT', 'חייב', 'Taxable'],
              ['EXEMPT', 'פטור', 'Exempt'],
              ['ZERO', 'אפס', 'Zero'],
            ],
            { readonly: false, required: true },
          ),
        ],
      },
    },
  },
  {
    name: 'ar.invoice_line',
    module: 'sales',
    label: l('שורת חשבונית', 'Invoice line'),
    plural: l('שורות חשבונית', 'Invoice lines'),
    display: 'description',
    fields: [
      num('line_no', 'שורה', 'Line', { readonly: true }),
      ref('invoice_id', 'ar.invoice', 'חשבונית', 'Invoice', { readonly: true }),
      text('description', 'תיאור', 'Description', { readonly: true }),
      num('quantity', 'כמות', 'Qty', { readonly: true }),
      money('unit_price', 'מחיר', 'Price', { readonly: true }),
      money('line_net', 'סכום', 'Net', { readonly: true }),
      money('line_vat', 'מע"מ', 'VAT', { readonly: true }),
    ],
    sql: `select id, company_id, line_no, invoice_id, description, quantity::text as quantity, unit_price::text as unit_price,
                 line_net::text as line_net, line_vat::text as line_vat from ar.invoice_line`,
    orderBy: 'line_no',
  },
  {
    name: 'ar.receipt',
    module: 'sales',
    label: l('קבלה', 'Receipt'),
    plural: l('קבלות', 'Receipts'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      ref('customer_id', 'ar.customer', 'לקוח', 'Customer', { readonly: true }),
      date('receipt_date', 'תאריך', 'Date', { readonly: true }),
      text('currency', 'מטבע', 'Currency', { readonly: true }),
      money('amount', 'סכום', 'Amount', { readonly: true }),
      text('payment_method', 'אמצעי תשלום', 'Method', { readonly: true }),
    ],
    sql: `select id, company_id, doc_no, customer_id, to_char(receipt_date, 'YYYY-MM-DD') as receipt_date, currency,
                 amount::text as amount, payment_method from ar.receipt`,
    orderBy: 'doc_no desc',
  },
  {
    name: 'purch.po',
    module: 'purch',
    label: l('הזמנת רכש', 'Purchase order'),
    plural: l('הזמנות רכש', 'Purchase orders'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר הזמנה', 'PO no.', { readonly: true }),
      ref('vendor_id', 'ap.vendor', 'ספק', 'Vendor', { required: true, input: 'vendorId' }),
      date('po_date', 'תאריך', 'Date', { required: true, input: 'poDate' }),
      text('currency', 'מטבע', 'Currency', { required: true, createOnly: true }),
      money('total', 'סכום', 'Total', { readonly: true }),
      status('status', 'סטטוס', 'Status', PO_STATUS),
    ],
    sql: `select p.id, p.company_id, p.doc_no, p.vendor_id, to_char(p.po_date, 'YYYY-MM-DD') as po_date, p.currency, p.custom,
                 t.total::numeric(20,2)::text as total,
                 case when t.billed >= t.qty then 'billed' when t.received >= t.qty then 'received'
                      when t.received > 0 then 'partial' else 'open' end as status
            from purch.po p
            cross join lateral (
              select coalesce(sum(l.qty * l.unit_price), 0) as total, coalesce(sum(l.qty), 0) as qty,
                     coalesce(sum((select coalesce(sum(r.qty), 0) from purch.receipt_line r where r.po_line_id = l.id)), 0) as received,
                     coalesce(sum((select coalesce(sum(m.qty), 0) from purch.match m where m.po_line_id = l.id)), 0) as billed
                from purch.po_line l where l.po_id = p.id) t`,
    orderBy: 'doc_no desc',
    create: {
      command: 'purch.createPO',
      lines: {
        key: 'lines',
        label: l('שורות', 'Lines'),
        fields: [
          ref('itemId', 'inv.item', 'פריט', 'Item', { required: true }),
          ref('warehouseId', 'inv.warehouse', 'מחסן', 'Warehouse', { required: true }),
          num('qty', 'כמות', 'Qty', { required: true }),
          money('unitPrice', 'מחיר', 'Price', { required: true }),
        ],
      },
    },
    customTable: 'purch.po',
    print: true,
    actions: [
      {
        key: 'receive',
        label: l('קלוט את כל הפתוח', 'Receive all open'),
        command: 'purch.receiveOpen',
        from: { poId: 'id' },
        date: 'receiptDate',
        rate: 'rate',
        when: { field: 'status', in: ['open', 'partial'] },
      },
    ],
  },
  {
    name: 'purch.po_line',
    module: 'purch',
    label: l('שורת הזמנת רכש', 'PO line'),
    plural: l('שורות הזמנה', 'PO lines'),
    display: 'line_no',
    fields: [
      num('line_no', 'שורה', 'Line', { readonly: true }),
      ref('po_id', 'purch.po', 'הזמנה', 'PO', { readonly: true }),
      ref('item_id', 'inv.item', 'פריט', 'Item', { readonly: true }),
      ref('warehouse_id', 'inv.warehouse', 'מחסן', 'Warehouse', { readonly: true }),
      num('qty', 'כמות', 'Qty', { readonly: true }),
      money('unit_price', 'מחיר', 'Price', { readonly: true }),
      num('received', 'התקבל', 'Received', { readonly: true }),
      num('billed', 'חויב', 'Billed', { readonly: true }),
    ],
    sql: `select l.id, l.company_id, l.line_no, l.po_id, l.item_id, l.warehouse_id, l.qty::text as qty, l.unit_price::text as unit_price,
                 (select coalesce(sum(r.qty), 0) from purch.receipt_line r where r.po_line_id = l.id)::text as received,
                 (select coalesce(sum(m.qty), 0) from purch.match m where m.po_line_id = l.id)::text as billed
            from purch.po_line l`,
    orderBy: 'line_no',
  },
  {
    name: 'purch.receipt',
    module: 'purch',
    label: l('קבלת סחורה', 'Goods receipt'),
    plural: l('קבלות סחורה', 'Goods receipts'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      ref('po_id', 'purch.po', 'הזמנה', 'PO', { readonly: true }),
      date('receipt_date', 'תאריך', 'Date', { readonly: true }),
      money('value', 'שווי', 'Value', { readonly: true }),
    ],
    sql: `select r.id, r.company_id, r.doc_no, r.po_id, to_char(r.receipt_date, 'YYYY-MM-DD') as receipt_date,
                 (select coalesce(sum(x.value_func), 0) from purch.receipt_line x where x.receipt_id = r.id)::numeric(20,2)::text as value
            from purch.receipt r`,
    orderBy: 'doc_no desc',
  },
  {
    name: 'ap.bill',
    module: 'purch',
    label: l('חשבונית ספק', 'Vendor bill'),
    plural: l('חשבוניות ספק', 'Vendor bills'),
    display: 'vendor_invoice_no',
    fields: [
      num('doc_no', 'מספר פנימי', 'No.', { readonly: true }),
      ref('vendor_id', 'ap.vendor', 'ספק', 'Vendor', { readonly: true }),
      text('vendor_invoice_no', 'חשבונית ספק', 'Vendor invoice', { readonly: true }),
      date('bill_date', 'תאריך', 'Date', { readonly: true }),
      date('due_date', 'לתשלום עד', 'Due', { readonly: true }),
      money('total', 'סה"כ', 'Total', { readonly: true }),
      money('open', 'יתרה', 'Open', { readonly: true }),
      status('pay_status', 'תשלום', 'Payment', PAY_STATUS),
    ],
    sql: `select b.id, b.company_id, b.doc_no, b.vendor_id, b.vendor_invoice_no, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date,
                 to_char(b.due_date, 'YYYY-MM-DD') as due_date, b.total::text as total,
                 (b.total - coalesce((select sum(a.amount) from ap.allocation a where a.bill_id = b.id), 0))::text as open,
                 case when b.total - coalesce((select sum(a.amount) from ap.allocation a where a.bill_id = b.id), 0) <= 0 then 'paid'
                      when exists (select 1 from ap.allocation a where a.bill_id = b.id) then 'partial' else 'open' end as pay_status
            from ap.bill b`,
    orderBy: 'doc_no desc',
  },
  {
    name: 'ap.bill_line',
    module: 'purch',
    label: l('שורת חשבונית ספק', 'Bill line'),
    plural: l('שורות', 'Bill lines'),
    display: 'description',
    fields: [
      num('line_no', 'שורה', 'Line', { readonly: true }),
      ref('bill_id', 'ap.bill', 'חשבונית', 'Bill', { readonly: true }),
      text('description', 'תיאור', 'Description', { readonly: true }),
      money('amount', 'סכום', 'Amount', { readonly: true }),
      money('line_vat', 'מע"מ', 'VAT', { readonly: true }),
    ],
    sql: `select id, company_id, line_no, bill_id, description, amount::text as amount, line_vat::text as line_vat from ap.bill_line`,
    orderBy: 'line_no',
  },
  {
    name: 'ap.payment',
    module: 'purch',
    label: l('תשלום לספק', 'Vendor payment'),
    plural: l('תשלומים לספקים', 'Vendor payments'),
    display: 'doc_no',
    fields: [
      num('doc_no', 'מספר', 'No.', { readonly: true }),
      ref('vendor_id', 'ap.vendor', 'ספק', 'Vendor', { readonly: true }),
      date('payment_date', 'תאריך', 'Date', { readonly: true }),
      money('gross', 'ברוטו', 'Gross', { readonly: true }),
      money('withholding', 'ניכוי במקור', 'Withholding', { readonly: true }),
    ],
    sql: `select id, company_id, doc_no, vendor_id, to_char(payment_date, 'YYYY-MM-DD') as payment_date,
                 gross::text as gross, withholding::text as withholding from ap.payment`,
    orderBy: 'doc_no desc',
  },
  ...LEDGER_FORMS,
  ...CONTRACT_FORMS,
];

/** The id a migrated record had in the previous system (Priority, NetSuite, Excel...). */
const LEGACY_FIELD = {
  key: 'legacy_id',
  type: 'text',
  label: { he: 'מזהה במערכת הקודמת', en: 'ID in previous system' },
  readonly: true,
  list: false,
} as FormDef['fields'][number];
/** Comma-separated record ids (drill-down windows). */
export const IDS = z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36}){0,999}$/i);
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;

/** How many rows of a form belong to one parent (the count on a sub-screen tab). */
export async function countForm(
  c: PoolClient,
  f: FormDef,
  companyId: string,
  parent: { field: string; id: string },
): Promise<number> {
  const pf = f.fields.find((x) => x.key === parent.field && x.type === 'ref');
  if (!pf) throw new EntityNotFound(`${f.name} has no reference ${parent.field}`);
  const r = await c.query<{ n: string }>(
    `select count(*)::text as n from (${f.sql}) t where t.company_id = $1 and t."${pf.key}" = $2`,
    [companyId, parent.id],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export function listForm(
  c: PoolClient,
  f: FormDef,
  companyId: string,
  parent?: { field: string; id: string },
  /** Search over every column of the row, on the server (not just the rows on screen). */
  q?: string,
  /** Reports and dashboards read every row (up to 50,000), screens the latest 1,000. */
  max = 1000,
  /** Drill-down: exactly these records, whatever their age. */
  ids?: string[],
): Promise<unknown[]> {
  const pf = parent ? f.fields.find((x) => x.key === parent.field && x.type === 'ref') : undefined;
  if (parent && !pf) throw new EntityNotFound(`${f.name} has no reference ${parent.field}`);
  const order = f.orderBy
    .split(',')
    .map((p) => p.trim().split(/\s+/))
    .filter(([k]) => k && IDENT.test(k))
    .map(([k, d]) => `"${k}"${d === 'desc' ? ' desc' : ''}`)
    .join(', ');
  return c
    .query(
      `select t.*, (select string_agg(k.source || ': ' || k.source_key, ', ' order by k.source)
                       from mig.source_key k where k.company_id = t.company_id and k.erp4_id = t.id::text) as legacy_id
         from (${f.sql}) t where t.company_id = $1${pf ? ` and t."${pf.key}" = $2` : ''}${q ? ` and t::text ilike $${pf ? 3 : 2}` : ''}${ids ? ` and t.id = any ($${2 + (pf ? 1 : 0) + (q ? 1 : 0)}::uuid[])` : ''} order by ${order || '1'} limit ${Math.min(Math.max(1, Math.trunc(max)), 50_000)}`,
      [
        companyId,
        ...(pf && parent ? [parent.id] : []),
        ...(q ? [`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`] : []),
        ...(ids ? [ids] : []),
      ],
    )
    .then((r) =>
      r.rows.map((row: Record<string, unknown>) => {
        const out = { ...row };
        delete out['company_id'];
        return out;
      }),
    );
}

const opt = <T extends z.ZodType>(s: T) => s.optional();
const name = z.string().min(1).max(200);

export function registerForms(deps: Deps): void {
  for (const f of FORMS) {
    defineQuery(deps, {
      name: `form.${f.name}`,
      module: f.module,
      summary: `${f.plural.en} as shown on screen (up to 1,000 rows; q searches every column; filter a child list with parentField and parentId).`,
      path: `/v1/f/${f.name}`,
      params: z.object({
        companyId: z.uuid(),
        parentField: z.string().regex(IDENT).optional(),
        parentId: z.uuid().optional(),
        q: z.string().max(100).optional(),
        /** all=1: every row (up to 50,000), for reports and dashboards. */
        all: z.enum(['1']).optional(),
        /** Drill-down: these records (comma-separated ids, up to 1,000). */
        ids: IDS.optional(),
        /** count=1 with a parent: just how many rows (the number on a sub-screen tab). */
        count: z.enum(['1']).optional(),
      }),
      run: async (c, p) =>
        p.count && p.parentField && p.parentId
          ? { count: await countForm(c, f, p.companyId, { field: p.parentField, id: p.parentId }) }
          : listForm(
              c,
              f,
              p.companyId,
              p.parentField && p.parentId ? { field: p.parentField, id: p.parentId } : undefined,
              p.q || undefined,
              p.all ? 50_000 : 1000,
              p.ids?.split(','),
            ),
    });
  }
  deps.app.get('/v1/forms', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    return FORMS.map((f) => {
      const out: Partial<FormDef> & { prints?: unknown } = { ...f };
      delete out.sql;
      delete out.print;
      // Every screen can show where a record came from (id in the previous system).
      out.fields = [...(out.fields ?? []), LEGACY_FIELD];
      const prints = printVariants(f.name);
      if (prints.length) out.prints = prints;
      return out;
    });
  });

  // ---- Master data updates (the create commands already exist) ----
  const update = (
    cmdName: string,
    table: string,
    entity: string,
    shape: Record<string, z.ZodType>,
    columns: Record<string, string>,
  ) =>
    defineCommand(deps, {
      name: cmdName,
      module: entity.split('.')[0] as string,
      summary: `Update a ${entity.split('.')[1]} (send only the fields to change; codes and currency stay).`,
      input: z.object({ companyId: z.uuid(), id: z.uuid(), ...shape }).strict(),
      operationKey: false,
      entity,
      handle: async (c, x) => {
        const sets: string[] = [];
        const vals: unknown[] = [x.id, x.companyId];
        for (const [k, col] of Object.entries(columns)) {
          const v = (x as Record<string, unknown>)[k];
          if (v === undefined) continue;
          vals.push(v);
          sets.push(`${col} = $${vals.length}`);
        }
        if (!sets.length) return { id: x.id };
        const r = await c.query(
          `update ${table} set ${sets.join(', ')} where id = $1 and company_id = $2 returning id`,
          vals,
        );
        if (!r.rowCount) throw new EntityNotFound(`${entity} not found`);
        if (table === 'ap.vendor') {
          // A withholding certificate needs its rate and validity, or the next payment fails.
          const v = await c.query<{ s: string; r: string | null; u: string | null }>(
            'select withholding_status as s, withholding_rate::text as r, withholding_valid_until::text as u from ap.vendor where id = $1',
            [x.id],
          );
          const w = v.rows[0];
          if (w?.s === 'certificate' && (w.r === null || w.u === null))
            throw new EntityNotFound(
              'a withholding certificate needs its rate and its valid-until date',
            );
        }
        return { id: x.id };
      },
      recordId: (r) => r.id,
      after: (_r, x) => x,
    });
  update(
    'ar.updateCustomer',
    'ar.customer',
    'ar.customer',
    {
      nameHe: opt(name),
      nameEn: opt(name),
      vatId: opt(z.string().max(20).nullable()),
      isLicensedDealer: opt(z.boolean()),
      termsDays: opt(z.number().int().min(0).max(365)),
      creditLimit: opt(
        z
          .string()
          .regex(/^\d{1,14}(\.\d{1,2})?$/)
          .nullable(),
      ),
      phone: opt(
        z
          .string()
          .regex(/^\+?[0-9 ()-]{6,20}$/)
          .nullable(),
      ),
      email: opt(
        z
          .string()
          .trim()
          .max(200)
          .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
          .nullable(),
      ),
      address: opt(z.string().trim().max(300).nullable()),
    },
    {
      nameHe: 'name_he',
      nameEn: 'name_en',
      vatId: 'vat_id',
      isLicensedDealer: 'is_licensed_dealer',
      termsDays: 'terms_days',
      creditLimit: 'credit_limit',
      phone: 'phone',
      email: 'email',
      address: 'address',
    },
  );
  update(
    'ap.updateVendor',
    'ap.vendor',
    'ap.vendor',
    {
      nameHe: opt(name),
      nameEn: opt(name),
      vatId: opt(z.string().max(20).nullable()),
      termsDays: opt(z.number().int().min(0).max(365)),
      withholdingStatus: opt(z.enum(['exempt', 'certificate', 'subject'])),
      withholdingRate: opt(
        z
          .string()
          .regex(/^\d{1,2}(\.\d{1,4})?$/)
          .nullable(),
      ),
      withholdingValidUntil: opt(z.iso.date().nullable()),
      phone: opt(
        z
          .string()
          .regex(/^\+?[0-9 ()-]{6,20}$/)
          .nullable(),
      ),
      email: opt(
        z
          .string()
          .trim()
          .max(200)
          .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
          .nullable(),
      ),
      address: opt(z.string().trim().max(300).nullable()),
    },
    {
      nameHe: 'name_he',
      nameEn: 'name_en',
      vatId: 'vat_id',
      termsDays: 'terms_days',
      withholdingStatus: 'withholding_status',
      withholdingRate: 'withholding_rate',
      withholdingValidUntil: 'withholding_valid_until',
      phone: 'phone',
      email: 'email',
      address: 'address',
    },
  );
  update(
    'inv.updateItem',
    'inv.item',
    'inv.item',
    {
      nameHe: opt(name),
      nameEn: opt(name),
      uom: opt(z.string().min(1).max(20)),
      salePrice: opt(
        z
          .string()
          .regex(/^\d{1,14}(\.\d{1,6})?$/)
          .nullable(),
      ),
      purchasePrice: opt(
        z
          .string()
          .regex(/^\d{1,14}(\.\d{1,6})?$/)
          .nullable(),
      ),
    },
    {
      nameHe: 'name_he',
      nameEn: 'name_en',
      uom: 'uom',
      salePrice: 'sale_price',
      purchasePrice: 'purchase_price',
    },
  );
  update(
    'inv.updateWarehouse',
    'inv.warehouse',
    'inv.warehouse',
    { nameHe: opt(name), nameEn: opt(name) },
    { nameHe: 'name_he', nameEn: 'name_en' },
  );

  // ---- Added columns on core forms ----
  const customTables = new Map(
    FORMS.filter((f) => f.customTable).map((f) => [f.name, f.customTable as string]),
  );
  defineCommand(deps, {
    name: 'form.setCustom',
    module: 'ui',
    summary:
      'Set values of columns the company added to a core screen (customers, vendors, items, orders).',
    input: z.object({
      companyId: z.uuid(),
      form: z.string().regex(/^[a-z]+\.[a-z_]+$/),
      id: z.uuid(),
      custom: z.record(z.string().regex(/^c_[a-z0-9_]{1,40}$/), z.unknown()),
    }),
    operationKey: false,
    entity: 'ui.custom_value',
    handle: async (c, x) => {
      const table = customTables.get(x.form);
      if (!table) throw new EntityNotFound(`${x.form} cannot take added columns`);
      const defs = (
        await c.query<CustomFieldDef>(
          'select key, type, label, options from ui.custom_field where company_id = $1 and entity = $2 and archived_at is null',
          [x.companyId, x.form],
        )
      ).rows;
      const values = checkCustom(x.custom, defs) ?? {};
      await checkPeople(c, x.companyId, values, defs);
      const r = await c.query(
        `update ${table} set custom = custom || $3::jsonb where id = $1 and company_id = $2 returning id`,
        [x.id, x.companyId, JSON.stringify(values)],
      );
      if (!r.rowCount) throw new EntityNotFound(`${x.form} not found`);
      return { id: x.id, form: x.form };
    },
    recordId: (r) => `${r.form}:${r.id}`,
    after: (_r, x) => x,
  });

  // ---- Bills of materials: a kit's components, one at a time ----
  defineCommand(deps, {
    name: 'inv.addComponent',
    module: 'inv',
    summary: 'Add a component to a kit (or change its quantity per kit).',
    input: z.object({
      companyId: z.uuid(),
      kitItemId: z.uuid(),
      componentItemId: z.uuid(),
      qtyPer: z.string().regex(/^\d{1,10}(\.\d{1,6})?$/),
    }),
    operationKey: false,
    entity: 'inv.bom_line',
    handle: async (c, x) => {
      // One change to a kit at a time: two people adding components never lose one.
      await c.query("select pg_advisory_xact_lock(hashtext('inv.bom:' || $1))", [x.kitItemId]);
      const cur = await c.query<{ component_item_id: string; qty_per: string }>(
        'select component_item_id, qty_per::text from inv.bom_line where company_id = $1 and kit_item_id = $2',
        [x.companyId, x.kitItemId],
      );
      const components = [
        ...cur.rows
          .filter((r) => r.component_item_id !== x.componentItemId)
          .map((r) => ({ itemId: r.component_item_id, qtyPer: r.qty_per })),
        { itemId: x.componentItemId, qtyPer: x.qtyPer },
      ];
      await setBom(c, { companyId: x.companyId, kitItemId: x.kitItemId, components });
      return { id: `${x.kitItemId}:${x.componentItemId}` };
    },
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'inv.removeComponent',
    module: 'inv',
    summary: 'Remove a component from a kit.',
    input: z.object({ companyId: z.uuid(), kitItemId: z.uuid(), componentItemId: z.uuid() }),
    operationKey: false,
    entity: 'inv.bom_line',
    handle: async (c, x) => {
      // One change to a kit at a time: two people adding components never lose one.
      await c.query("select pg_advisory_xact_lock(hashtext('inv.bom:' || $1))", [x.kitItemId]);
      const cur = await c.query<{ component_item_id: string; qty_per: string }>(
        'select component_item_id, qty_per::text from inv.bom_line where company_id = $1 and kit_item_id = $2',
        [x.companyId, x.kitItemId],
      );
      const left = cur.rows
        .filter((r) => r.component_item_id !== x.componentItemId)
        .map((r) => ({ itemId: r.component_item_id, qtyPer: r.qty_per }));
      if (!left.length) throw new EntityNotFound('a kit keeps at least one component');
      await setBom(c, { companyId: x.companyId, kitItemId: x.kitItemId, components: left });
      return { id: `${x.kitItemId}:${x.componentItemId}` };
    },
    recordId: (r) => r.id,
  });

  // ---- One-click document flow (Priority: "copy to delivery / invoice / receipt") ----
  const openLines = async (c: PoolClient, sql: string, id: string, companyId: string) =>
    (await c.query<{ id: string; open: string }>(sql, [id, companyId])).rows.filter(
      (r) => Number(r.open) > 0,
    );
  defineCommand(deps, {
    name: 'sales.deliverOpen',
    module: 'sales',
    summary: 'Deliver every open quantity of a sales order in one delivery note.',
    input: z.object({
      companyId: z.uuid(),
      soId: z.uuid(),
      deliveryDate: z.iso.date(),
      operationKey: z.string().min(1).max(55),
    }),
    operationKey: true,
    entity: 'sales.delivery',
    handle: async (c, x, by) => {
      const lines = await openLines(
        c,
        `select l.id, (l.qty - coalesce((select sum(d.qty) from sales.delivery_line d where d.so_line_id = l.id), 0))::text as open
           from sales.so_line l where l.so_id = $1 and l.company_id = $2 order by l.line_no`,
        x.soId,
        x.companyId,
      );
      if (!lines.length) throw new SalesError('nothing is left to deliver on this order');
      return deliver(c, { ...x, lines: lines.map((l) => ({ soLineId: l.id, qty: l.open })) }, by);
    },
    recordId: (r) => r.id,
  });
  defineCommand(deps, {
    name: 'sales.invoiceOpen',
    module: 'sales',
    summary: 'Invoice every delivered, not yet invoiced quantity of a sales order.',
    input: z.object({
      companyId: z.uuid(),
      soId: z.uuid(),
      issueDate: z.iso.date(),
      rate: z
        .string()
        .regex(/^\d{1,10}(\.\d{1,10})?$/)
        .optional(),
      operationKey: z.string().min(1).max(100),
    }),
    operationKey: true,
    entity: 'ar.invoice',
    handle: async (c, x, by) => {
      const lines = await openLines(
        c,
        `select l.id, (coalesce((select sum(d.qty) from sales.delivery_line d where d.so_line_id = l.id), 0)
                      - coalesce((select sum(k.qty) from sales.invoice_link k where k.so_line_id = l.id), 0))::text as open
           from sales.so_line l where l.so_id = $1 and l.company_id = $2 order by l.line_no`,
        x.soId,
        x.companyId,
      );
      if (!lines.length) throw new SalesError('nothing delivered is waiting to be invoiced');
      const rest: Omit<typeof x, 'soId'> & { soId?: string } = { ...x };
      delete rest.soId;
      return invoiceDeliveries(
        c,
        { ...rest, lines: lines.map((l) => ({ soLineId: l.id, qty: l.open })) },
        by,
      );
    },
    recordId: (r) => r.invoiceId,
  });
  defineCommand(deps, {
    name: 'purch.receiveOpen',
    module: 'purch',
    summary: 'Receive every open quantity of a purchase order in one goods receipt.',
    input: z.object({
      companyId: z.uuid(),
      poId: z.uuid(),
      receiptDate: z.iso.date(),
      rate: z
        .string()
        .regex(/^\d{1,10}(\.\d{1,10})?$/)
        .optional(),
      operationKey: z.string().min(1).max(60),
    }),
    operationKey: true,
    entity: 'purch.receipt',
    handle: async (c, x, by) => {
      const lines = await openLines(
        c,
        `select l.id, (l.qty - coalesce((select sum(r.qty) from purch.receipt_line r where r.po_line_id = l.id), 0))::text as open
           from purch.po_line l where l.po_id = $1 and l.company_id = $2 order by l.line_no`,
        x.poId,
        x.companyId,
      );
      if (!lines.length) throw new SalesError('nothing is left to receive on this order');
      return receiveGoods(
        c,
        { ...x, lines: lines.map((l) => ({ poLineId: l.id, qty: l.open })) },
        by,
      );
    },
    recordId: (r) => (r as { id: string }).id,
  });
}
