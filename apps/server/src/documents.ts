import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { withSession } from '@erp4/kernel';
import { defineCommand, defineQuery, inCompany, type Deps } from './api-surface.ts';

/**
 * Document production: every document the ERP issues, printed in one clean layout with the
 * issuing company's logo, colour and details, in Hebrew (right to left) or English (left to
 * right), by the `lang` the app sends. Tax invoices, credit notes and receipts are legal
 * documents: the first print is the original (מקור / Original) and every later print is marked
 * as a copy (העתק נאמן למקור / True copy of the original). Every print is logged. Legal content
 * of Israeli documents follows the book-keeping rules as far as verified; open points are in
 * docs/regulation/il/OPEN-QUESTIONS.md (IL-Q5) [VERIFY].
 */

export const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

/** The language a document prints in. Hebrew is the default (today's behaviour). */
export type Lang = 'he' | 'en';
export const LANG = z.enum(['he', 'en']).default('he');

/** A date as dd/mm/yyyy, escaped (anything that is not a date prints as text, never as HTML). */
const ymd = (d: string | null | undefined) =>
  d ? esc(/^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10).split('-').reverse().join('/') : d) : '';
const SYMBOL: Record<string, string> = { ILS: '₪', USD: '$', EUR: '€', GBP: '£' };

/** Everything a loader needs to print in one language. */
export interface Ctx {
  lang: Lang;
  /** Picks the Hebrew or the English text. */
  L: (he: string, en: string) => string;
  amt: (v: unknown) => string;
  qty: (v: unknown) => string;
  money: (v: unknown, ccy: string) => string;
  num: (v: unknown, maxFrac: number) => string;
  /** SQL for a row's name in this language (English falls back to Hebrew). `a` is a fixed alias. */
  nm: (a: string) => string;
}

export function ctx(lang: Lang): Ctx {
  const locale = lang === 'en' ? 'en-US' : 'he-IL';
  const amt = (v: unknown) =>
    v === null || v === undefined || v === ''
      ? ''
      : Number(v).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return {
    lang,
    L: (he, en) => (lang === 'en' ? en : he),
    amt,
    qty: (v) => Number(v ?? 0).toLocaleString(locale, { maximumFractionDigits: 4 }),
    money: (v, ccy) => {
      const a = amt(v);
      return a && ccy ? `${a} ${SYMBOL[ccy] ?? ccy}` : a;
    },
    num: (v, maxFrac) => Number(v).toLocaleString(locale, { maximumFractionDigits: maxFrac }),
    nm: (a) =>
      lang === 'en' ? `coalesce(nullif(${a}.name_en, ''), ${a}.name_he)` : `${a}.name_he`,
  };
}

/** One printed document. Cells in `lines` and `sections` are already escaped HTML. */
export interface Doc {
  title: string;
  number: string;
  date: string;
  /** Document details shown beside the party (label, value). */
  meta: [string, string][];
  party: { label: string; name: string; details: string[] } | null;
  cols: { label: string; num?: boolean }[];
  lines: string[][];
  /** Further tables (receipt allocations, payment breakdown). */
  sections?: { title: string; cols: { label: string; num?: boolean }[]; lines: string[][] }[];
  /** Subtotal rows, then the grand total (the last row is highlighted). */
  totals: [string, string][];
  notes: string[];
  currency: string;
  /** Legal document: original / copy marking. */
  legal?: boolean;
  /** Show the bank details for payment (invoices, quotes, pro-forma). */
  bank?: boolean;
  /** Signature lines (delivery, goods received, payment voucher). */
  sign?: string[];
}

export interface Profile {
  /** The company's name in the document's language. */
  name: string;
  vat_id: string | null;
  legal_id: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  logo: string | null;
  accent: string;
  footer: string | null;
  bank_details: string | null;
}

async function profile(c: PoolClient, companyId: string, x: Ctx): Promise<Profile | undefined> {
  return (
    await c.query<Profile>(
      `select ${x.nm('co')} as name, co.vat_id, co.legal_id, p.address, p.phone, p.email, p.website, p.logo,
              coalesce(p.accent, '#0f766e') as accent, p.footer, p.bank_details
         from core.company co left join core.company_profile p on p.company_id = co.id
        where co.id = $1`,
      [companyId],
    )
  ).rows[0];
}

const partyDetails = (
  x: Ctx,
  p: {
    vat_id?: string | null;
    address?: string | null;
    phone?: string | null;
    email?: string | null;
  },
) =>
  [
    p.vat_id ? `${x.L('ח.פ / עוסק', 'VAT / Reg. no.')} ${p.vat_id}` : '',
    p.address ?? '',
    [p.phone, p.email].filter(Boolean).join(' · '),
  ].filter(Boolean);

const PAY_METHOD: Record<string, [string, string]> = {
  cash: ['מזומן', 'Cash'],
  cheque: ["צ'ק", 'Cheque'],
  credit_card: ['כרטיס אשראי', 'Credit card'],
  bank_transfer: ['העברה בנקאית', 'Bank transfer'],
  standing_order: ['הוראת קבע', 'Standing order'],
  other: ['אחר', 'Other'],
};
const LINE_KIND: Record<string, [string, string]> = {
  fixed: ['קבוע', 'Fixed'],
  per_user: ['לפי משתמש', 'Per user'],
  usage: ['לפי שימוש', 'Usage'],
  credits: ['קרדיטים', 'Credits'],
};
const PERIOD: Record<string, [string, string]> = {
  monthly: ['חודשי', 'Monthly'],
  quarterly: ['רבעוני', 'Quarterly'],
  yearly: ['שנתי', 'Yearly'],
};
/** A label from one of the maps above, or the code itself. */
const pick = (x: Ctx, map: Record<string, [string, string]>, k: string) => {
  const v = Object.hasOwn(map, k) ? map[k] : undefined;
  return v ? x.L(v[0], v[1]) : k;
};

type Loader = (c: PoolClient, companyId: string, id: string, x: Ctx) => Promise<Doc | null>;

const soLoader =
  (variant: 'order' | 'quote' | 'proforma'): Loader =>
  async (c, companyId, id, x) => {
    const { L, amt, qty, money } = x;
    const h = (
      await c.query<{
        doc_no: string;
        so_date: string;
        currency: string;
        name: string;
        vat_id: string | null;
        address: string | null;
        phone: string | null;
        email: string | null;
        terms_days: number | null;
        cancelled: boolean;
      }>(
        `select s.doc_no::text, to_char(s.so_date, 'YYYY-MM-DD') as so_date, s.currency, ${x.nm('c')} as name, c.vat_id,
                c.address, c.phone, c.email, c.terms_days, s.cancelled_at is not null as cancelled
           from sales.so s join ar.customer c on c.id = s.customer_id where s.id = $1 and s.company_id = $2`,
        [id, companyId],
      )
    ).rows[0];
    if (!h) return null;
    const lines = (
      await c.query<{ sku: string; name: string; qty: string; unit_price: string }>(
        `select i.sku, ${x.nm('i')} as name, l.qty::text, l.unit_price::text from sales.so_line l join inv.item i on i.id = l.item_id
          where l.so_id = $1 order by l.line_no`,
        [id],
      )
    ).rows;
    const total = lines.reduce((s, l) => s + Number(l.qty) * Number(l.unit_price), 0);
    const title =
      variant === 'quote'
        ? L('הצעת מחיר', 'Price quote')
        : variant === 'proforma'
          ? L('חשבון עסקה', 'Pro-forma invoice')
          : L('אישור הזמנה', 'Order confirmation');
    return {
      title,
      number: h.doc_no,
      date: h.so_date,
      meta: [
        ...(h.terms_days !== null
          ? ([
              [
                L('תנאי תשלום', 'Payment terms'),
                L(`שוטף + ${h.terms_days}`, `End of month + ${h.terms_days}`),
              ],
            ] as [string, string][])
          : []),
        ...(h.cancelled
          ? ([[L('סטטוס', 'Status'), L('מבוטלת', 'Cancelled')]] as [string, string][])
          : []),
      ],
      party: { label: L('לכבוד', 'To'), name: h.name, details: partyDetails(x, h) },
      cols: [
        { label: L('מק"ט', 'SKU') },
        { label: L('תיאור', 'Description') },
        { label: L('כמות', 'Quantity'), num: true },
        { label: L('מחיר יחידה', 'Unit price'), num: true },
        { label: L('סכום', 'Amount'), num: true },
      ],
      lines: lines.map((l) => [
        esc(l.sku),
        esc(l.name),
        qty(l.qty),
        amt(l.unit_price),
        amt(Number(l.qty) * Number(l.unit_price)),
      ]),
      totals: [[L('סה"כ לפני מע"מ', 'Total before VAT'), money(total, h.currency)]],
      notes: [
        L(
          'המחירים אינם כוללים מע"מ; מע"מ יתווסף כחוק.',
          'Prices exclude VAT; VAT will be added as required by law.',
        ),
        ...(variant === 'quote'
          ? [
              L(
                'ההצעה בתוקף ל-30 יום מתאריך ההצעה.',
                'This quote is valid for 30 days from its date.',
              ),
            ]
          : []),
        ...(variant !== 'order'
          ? [L('מסמך זה אינו חשבונית מס.', 'This document is not a tax invoice.')]
          : []),
      ],
      currency: h.currency,
      bank: variant !== 'order',
    };
  };

/** Statement line kinds (codes from the query below). */
const KIND: Record<string, [string, string]> = {
  credit_note: ['חשבונית זיכוי', 'Credit note'],
  opening: ['יתרת פתיחה', 'Opening balance'],
  invoice: ['חשבונית מס', 'Tax invoice'],
  receipt: ['קבלה', 'Receipt'],
  bill: ['חשבונית ספק', 'Vendor invoice'],
  payment: ['תשלום', 'Payment'],
};

/** A customer's or vendor's account statement, in their currency, with a running balance. */
const statement =
  (side: 'customer' | 'vendor'): Loader =>
  async (c, companyId, id, x) => {
    const { L, amt, money } = x;
    const cust = side === 'customer';
    const p = (
      await c.query<{
        code: string;
        name: string;
        vat_id: string | null;
        address: string | null;
        phone: string | null;
        email: string | null;
        currency: string;
      }>(
        `select p.code, ${x.nm('p')} as name, p.vat_id, p.address, p.phone, p.email, p.currency
           from ${cust ? 'ar.customer' : 'ap.vendor'} p where p.id = $1 and p.company_id = $2`,
        [id, companyId],
      )
    ).rows[0];
    if (!p) return null;
    const rows = (
      await c.query<{ d: string; kind: string; no: string; ref: string | null; amount: string }>(
        cust
          ? `select * from (
               select to_char(issue_date, 'YYYY-MM-DD') as d,
                      case doc_type when 'credit_note' then 'credit_note' when 'opening' then 'opening' else 'invoice' end as kind,
                      doc_no::text as no, to_char(due_date, 'YYYY-MM-DD') as ref,
                      (total * case when doc_type = 'credit_note' then -1 else 1 end)::text as amount
                 from ar.invoice where customer_id = $1
               union all
               select to_char(receipt_date, 'YYYY-MM-DD'), 'receipt', doc_no::text, null, (-amount)::text
                 from ar.receipt where customer_id = $1) t
             order by d, no limit 1000`
          : `select * from (
               select to_char(bill_date, 'YYYY-MM-DD') as d, 'bill' as kind,
                      doc_no::text as no, vendor_invoice_no as ref, total::text as amount
                 from ap.bill where vendor_id = $1
               union all
               select to_char(payment_date, 'YYYY-MM-DD'), 'payment', doc_no::text, null, (-gross)::text
                 from ap.payment where vendor_id = $1) t
             order by d, no limit 1000`,
        [id],
      )
    ).rows;
    let bal = 0;
    const lines = rows.map((r) => {
      bal += Number(r.amount);
      const a = Number(r.amount);
      return [
        ymd(r.d),
        esc(pick(x, KIND, r.kind)),
        esc(r.no),
        cust ? ymd(r.ref) : esc(r.ref ?? ''),
        a > 0 ? amt(a) : '',
        a < 0 ? amt(-a) : '',
        amt(bal),
      ];
    });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(
      new Date(),
    );
    const debit = L('חובה', 'Debit');
    const credit = L('זכות', 'Credit');
    return {
      title: cust ? L('כרטסת לקוח', 'Customer statement') : L('כרטסת ספק', 'Vendor statement'),
      number: p.code,
      date: today,
      meta: [[L('מספר תנועות', 'Transactions'), String(rows.length)]],
      party: {
        label: cust ? L('לקוח', 'Customer') : L('ספק', 'Vendor'),
        name: p.name,
        details: partyDetails(x, p),
      },
      cols: [
        { label: L('תאריך', 'Date') },
        { label: L('מסמך', 'Document') },
        { label: L('מספר', 'Number') },
        { label: cust ? L('לתשלום עד', 'Due date') : L('חשבונית ספק', 'Vendor invoice') },
        { label: cust ? debit : credit, num: true },
        { label: cust ? credit : debit, num: true },
        { label: L('יתרה', 'Balance'), num: true },
      ],
      lines,
      totals: [
        [
          cust ? L('יתרה לתשלום', 'Balance due') : L('יתרה לתשלום לספק', 'Balance due to vendor'),
          money(bal, p.currency),
        ],
      ],
      notes: [
        L(
          'אם היתרה אינה תואמת את הרישומים אצלכם, נשמח שתעדכנו אותנו.',
          'If this balance does not match your records, please let us know.',
        ),
      ],
      currency: p.currency,
    };
  };

/** Every document type, keyed by form and variant ('' is the form's main document). */
const LOADERS: Record<string, Record<string, Loader>> = {
  'ar.invoice': {
    '': async (c, companyId, id, x) => {
      const { L, amt, qty, money } = x;
      const h = (
        await c.query<{
          doc_type: string;
          doc_no: string;
          issue_date: string;
          due_date: string | null;
          currency: string;
          rate: string | null;
          subtotal: string;
          vat_amount: string;
          total: string;
          allocation_number: string | null;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
          credit_no: string | null;
        }>(
          // The customer's name as issued (snapshot) wins when the customer was renamed since; in
          // English, not a Hebrew snapshot of a customer that has an English name (English demos
          // issued before their names were fixed, 0078).
          `select i.doc_type, i.doc_no::text, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, to_char(i.due_date, 'YYYY-MM-DD') as due_date,
                  i.currency, i.rate::text, i.subtotal::text, i.vat_amount::text, i.total::text, i.allocation_number,
                  ${
                    x.lang === 'en'
                      ? `case when i.customer_name is not null and i.customer_name <> c.name_he and i.customer_name <> c.name_en and (i.customer_name !~ '[א-ת]' or coalesce(c.name_en, '') = '') then i.customer_name else ${x.nm('c')} end`
                      : 'coalesce(i.customer_name, c.name_he)'
                  } as name,
                  coalesce(i.customer_vat_id, c.vat_id) as vat_id,
                  c.address, c.phone, c.email,
                  (select o.doc_no::text from ar.invoice o where o.id = i.credit_of_id) as credit_no
             from ar.invoice i join ar.customer c on c.id = i.customer_id
            where i.id = $1 and i.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{
          description: string;
          quantity: string;
          unit_price: string;
          line_net: string;
          tax_rate: string;
          line_vat: string;
        }>(
          'select description, quantity::text, unit_price::text, line_net::text, tax_rate::text, line_vat::text from ar.invoice_line where invoice_id = $1 order by line_no',
          [id],
        )
      ).rows;
      const credit = h.doc_type === 'credit_note';
      const pct = (r: string) => `${Number(r) * (Number(r) <= 1 ? 100 : 1)}%`;
      const vat = L('מע"מ', 'VAT');
      return {
        title: credit
          ? L('חשבונית מס זיכוי', 'Tax invoice - credit note')
          : h.doc_type === 'opening'
            ? L('חשבונית (יתרת פתיחה)', 'Invoice (opening balance)')
            : L('חשבונית מס', 'Tax invoice'),
        number: h.doc_no,
        date: h.issue_date,
        meta: [
          ...(h.due_date
            ? ([[L('לתשלום עד', 'Due date'), ymd(h.due_date)]] as [string, string][])
            : []),
          ...(h.credit_no
            ? ([[L('זיכוי לחשבונית', 'Credit for invoice'), h.credit_no]] as [string, string][])
            : []),
          // The 9 rightmost digits are printed (ITA allocation number, spec §8).
          ...(h.allocation_number
            ? ([[L('מספר הקצאה', 'Allocation number'), h.allocation_number.slice(-9)]] as [
                string,
                string,
              ][])
            : []),
          ...(h.currency !== 'ILS' && h.rate
            ? ([[L('שער', 'Exchange rate'), x.num(h.rate, 6)]] as [string, string][])
            : []),
        ],
        party: { label: L('לכבוד', 'To'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('תיאור', 'Description') },
          { label: L('כמות', 'Quantity'), num: true },
          { label: L('מחיר יחידה', 'Unit price'), num: true },
          { label: vat, num: true },
          { label: L('סכום', 'Amount'), num: true },
        ],
        lines: lines.map((l) => [
          esc(l.description),
          qty(l.quantity),
          amt(l.unit_price),
          pct(l.tax_rate),
          amt(l.line_net),
        ]),
        totals: [
          [L('סה"כ לפני מע"מ', 'Total before VAT'), money(h.subtotal, h.currency)],
          [vat, money(h.vat_amount, h.currency)],
          [
            credit ? L('סה"כ זיכוי', 'Total credit') : L('סה"כ לתשלום', 'Total due'),
            money(h.total, h.currency),
          ],
        ],
        notes: [],
        currency: h.currency,
        legal: true,
        bank: !credit,
      };
    },
  },
  'ar.receipt': {
    '': async (c, companyId, id, x) => {
      const { L, amt, money } = x;
      const h = (
        await c.query<{
          doc_no: string;
          receipt_date: string;
          currency: string;
          amount: string;
          payment_method: string;
          cheque: {
            bank: string;
            branch: string;
            account: string;
            number: string;
            dueDate: string;
          } | null;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select r.doc_no::text, to_char(r.receipt_date, 'YYYY-MM-DD') as receipt_date, r.currency, r.amount::text,
                  r.payment_method, r.cheque, ${x.nm('c')} as name, c.vat_id, c.address, c.phone, c.email
             from ar.receipt r join ar.customer c on c.id = r.customer_id where r.id = $1 and r.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const alloc = (
        await c.query<{ doc_no: string; issue_date: string; amount: string }>(
          `select i.doc_no::text, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, a.amount::text
             from ar.allocation a join ar.invoice i on i.id = a.invoice_id
            where a.receipt_id = $1 order by i.doc_no`,
          [id],
        )
      ).rows;
      const q = h.cheque;
      const details = q
        ? `${L('בנק', 'Bank')} ${esc(q.bank)} · ${L('סניף', 'Branch')} ${esc(q.branch)} · ${L('חשבון', 'Account')} ${esc(q.account)} · ${L("צ'ק", 'Cheque')} ${esc(q.number)}`
        : '';
      const date = L('תאריך', 'Date');
      const sum = L('סכום', 'Amount');
      return {
        title: L('קבלה', 'Receipt'),
        number: h.doc_no,
        date: h.receipt_date,
        meta: [],
        party: {
          label: L('התקבל מאת', 'Received from'),
          name: h.name,
          details: partyDetails(x, h),
        },
        cols: [
          { label: L('אמצעי תשלום', 'Payment method') },
          { label: L('פרטים', 'Details') },
          { label: date },
          { label: sum, num: true },
        ],
        lines: [
          [
            esc(pick(x, PAY_METHOD, h.payment_method)),
            details,
            ymd(q?.dueDate ?? h.receipt_date),
            amt(h.amount),
          ],
        ],
        sections: alloc.length
          ? [
              {
                title: L('על חשבון', 'Applied to'),
                cols: [
                  { label: L('חשבונית', 'Invoice') },
                  { label: date },
                  { label: sum, num: true },
                ],
                lines: alloc.map((a) => [esc(a.doc_no), ymd(a.issue_date), amt(a.amount)]),
              },
            ]
          : [],
        totals: [[L('סה"כ התקבל', 'Total received'), money(h.amount, h.currency)]],
        notes: [],
        currency: h.currency,
        legal: true,
      };
    },
  },
  'sales.so': { '': soLoader('order'), quote: soLoader('quote'), proforma: soLoader('proforma') },
  'sales.delivery': {
    '': async (c, companyId, id, x) => {
      const { L, qty } = x;
      const h = (
        await c.query<{
          doc_no: string;
          delivery_date: string;
          so_no: string;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select d.doc_no::text, to_char(d.delivery_date, 'YYYY-MM-DD') as delivery_date, s.doc_no::text as so_no,
                  ${x.nm('c')} as name, c.vat_id, c.address, c.phone, c.email
             from sales.delivery d join sales.so s on s.id = d.so_id join ar.customer c on c.id = s.customer_id
            where d.id = $1 and d.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{ sku: string; name: string; qty: string; uom: string; wh: string }>(
          `select i.sku, ${x.nm('i')} as name, x.qty::text, i.uom, ${x.nm('w')} as wh from sales.delivery_line x
             join sales.so_line l on l.id = x.so_line_id join inv.item i on i.id = l.item_id join inv.warehouse w on w.id = l.warehouse_id
            where x.delivery_id = $1 order by l.line_no`,
          [id],
        )
      ).rows;
      return {
        title: L('תעודת משלוח', 'Delivery note'),
        number: h.doc_no,
        date: h.delivery_date,
        meta: [[L('להזמנה', 'For order'), h.so_no]],
        party: { label: L('לכבוד', 'To'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('מק"ט', 'SKU') },
          { label: L('תיאור', 'Description') },
          { label: L('יחידה', 'Unit') },
          { label: L('כמות', 'Quantity'), num: true },
          { label: L('ממחסן', 'From warehouse') },
        ],
        lines: lines.map((l) => [esc(l.sku), esc(l.name), esc(l.uom), qty(l.qty), esc(l.wh)]),
        totals: [],
        notes: [],
        currency: '',
        sign: [L('שם המקבל', "Recipient's name"), L('חתימה', 'Signature'), L('תאריך', 'Date')],
      };
    },
  },
  'purch.po': {
    '': async (c, companyId, id, x) => {
      const { L, amt, qty, money } = x;
      const h = (
        await c.query<{
          doc_no: string;
          po_date: string;
          currency: string;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select p.doc_no::text, to_char(p.po_date, 'YYYY-MM-DD') as po_date, p.currency, ${x.nm('v')} as name, v.vat_id,
                  v.address, v.phone, v.email
             from purch.po p join ap.vendor v on v.id = p.vendor_id where p.id = $1 and p.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{
          sku: string;
          name: string;
          qty: string;
          unit_price: string;
          wh: string;
        }>(
          `select i.sku, ${x.nm('i')} as name, l.qty::text, l.unit_price::text, ${x.nm('w')} as wh from purch.po_line l
             join inv.item i on i.id = l.item_id join inv.warehouse w on w.id = l.warehouse_id
            where l.po_id = $1 order by l.line_no`,
          [id],
        )
      ).rows;
      const total = lines.reduce((s, l) => s + Number(l.qty) * Number(l.unit_price), 0);
      return {
        title: L('הזמנת רכש', 'Purchase order'),
        number: h.doc_no,
        date: h.po_date,
        meta: [],
        party: { label: L('לכבוד הספק', 'To vendor'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('מק"ט', 'SKU') },
          { label: L('תיאור', 'Description') },
          { label: L('למחסן', 'To warehouse') },
          { label: L('כמות', 'Quantity'), num: true },
          { label: L('מחיר יחידה', 'Unit price'), num: true },
          { label: L('סכום', 'Amount'), num: true },
        ],
        lines: lines.map((l) => [
          esc(l.sku),
          esc(l.name),
          esc(l.wh),
          qty(l.qty),
          amt(l.unit_price),
          amt(Number(l.qty) * Number(l.unit_price)),
        ]),
        totals: [[L('סה"כ לפני מע"מ', 'Total before VAT'), money(total, h.currency)]],
        notes: [
          L(
            'נא לציין את מספר ההזמנה בתעודת המשלוח ובחשבונית.',
            'Please quote the order number on the delivery note and the invoice.',
          ),
        ],
        currency: h.currency,
        sign: [L('מאשר ההזמנה', 'Approved by'), L('חתימה', 'Signature')],
      };
    },
  },
  'purch.receipt': {
    '': async (c, companyId, id, x) => {
      const { L, qty } = x;
      const h = (
        await c.query<{
          doc_no: string;
          receipt_date: string;
          po_no: string;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select r.doc_no::text, to_char(r.receipt_date, 'YYYY-MM-DD') as receipt_date, p.doc_no::text as po_no,
                  ${x.nm('v')} as name, v.vat_id, v.address, v.phone, v.email
             from purch.receipt r join purch.po p on p.id = r.po_id join ap.vendor v on v.id = p.vendor_id
            where r.id = $1 and r.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{ sku: string; name: string; uom: string; qty: string; wh: string }>(
          `select i.sku, ${x.nm('i')} as name, i.uom, x.qty::text, ${x.nm('w')} as wh from purch.receipt_line x
             join purch.po_line l on l.id = x.po_line_id join inv.item i on i.id = l.item_id join inv.warehouse w on w.id = l.warehouse_id
            where x.receipt_id = $1 order by l.line_no`,
          [id],
        )
      ).rows;
      return {
        title: L('תעודת קבלת סחורה', 'Goods received note'),
        number: h.doc_no,
        date: h.receipt_date,
        meta: [[L('להזמנת רכש', 'For purchase order'), h.po_no]],
        party: { label: L('מהספק', 'From vendor'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('מק"ט', 'SKU') },
          { label: L('תיאור', 'Description') },
          { label: L('יחידה', 'Unit') },
          { label: L('כמות שהתקבלה', 'Quantity received'), num: true },
          { label: L('למחסן', 'To warehouse') },
        ],
        lines: lines.map((l) => [esc(l.sku), esc(l.name), esc(l.uom), qty(l.qty), esc(l.wh)]),
        totals: [],
        notes: [],
        currency: '',
        sign: [L('התקבל על ידי', 'Received by'), L('חתימה', 'Signature')],
      };
    },
  },
  'ap.bill': {
    '': async (c, companyId, id, x) => {
      const { L, amt, money } = x;
      const h = (
        await c.query<{
          doc_no: string;
          bill_date: string;
          due_date: string | null;
          vendor_invoice_no: string | null;
          currency: string;
          subtotal: string;
          vat_amount: string;
          total: string;
          allocation_number: string | null;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select b.doc_no::text, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date, to_char(b.due_date, 'YYYY-MM-DD') as due_date,
                  b.vendor_invoice_no, b.currency, b.subtotal::text, b.vat_amount::text, b.total::text, b.allocation_number,
                  ${x.nm('v')} as name, v.vat_id, v.address, v.phone, v.email
             from ap.bill b join ap.vendor v on v.id = b.vendor_id where b.id = $1 and b.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{
          description: string;
          code: string | null;
          account: string | null;
          amount: string;
          line_vat: string;
        }>(
          `select l.description, a.code, ${x.nm('a')} as account, l.amount::text, l.line_vat::text
             from ap.bill_line l left join ledger.account a on a.id = l.expense_account_id
            where l.bill_id = $1 order by l.line_no`,
          [id],
        )
      ).rows;
      const vat = L('מע"מ', 'VAT');
      return {
        title: L('רישום חשבונית ספק', 'Vendor bill voucher'),
        number: h.doc_no,
        date: h.bill_date,
        meta: [
          ...(h.vendor_invoice_no
            ? ([[L('חשבונית הספק', 'Vendor invoice'), h.vendor_invoice_no]] as [string, string][])
            : []),
          ...(h.due_date
            ? ([[L('לתשלום עד', 'Due date'), ymd(h.due_date)]] as [string, string][])
            : []),
          ...(h.allocation_number
            ? ([[L('מספר הקצאה', 'Allocation number'), h.allocation_number.slice(-9)]] as [
                string,
                string,
              ][])
            : []),
        ],
        party: { label: L('ספק', 'Vendor'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('תיאור', 'Description') },
          { label: L('חשבון הוצאה', 'Expense account') },
          { label: vat, num: true },
          { label: L('סכום', 'Amount'), num: true },
        ],
        lines: lines.map((l) => [
          esc(l.description),
          esc([l.code, l.account].filter(Boolean).join(' ')),
          amt(l.line_vat),
          amt(l.amount),
        ]),
        totals: [
          [L('סה"כ לפני מע"מ', 'Total before VAT'), money(h.subtotal, h.currency)],
          [vat, money(h.vat_amount, h.currency)],
          [L('סה"כ', 'Total'), money(h.total, h.currency)],
        ],
        notes: [
          L(
            'מסמך פנימי: רישום חשבונית שהתקבלה מהספק.',
            'Internal document: record of an invoice received from the vendor.',
          ),
        ],
        currency: h.currency,
      };
    },
  },
  'ap.payment': {
    '': async (c, companyId, id, x) => {
      const { L, amt, money } = x;
      const h = (
        await c.query<{
          doc_no: string;
          payment_date: string;
          currency: string;
          gross: string;
          withholding: string;
          withholding_rate: string | null;
          name: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select p.doc_no::text, to_char(p.payment_date, 'YYYY-MM-DD') as payment_date, p.currency, p.gross::text,
                  p.withholding::text, p.withholding_rate::text, ${x.nm('v')} as name, v.vat_id, v.address, v.phone, v.email
             from ap.payment p join ap.vendor v on v.id = p.vendor_id where p.id = $1 and p.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const alloc = (
        await c.query<{
          doc_no: string;
          vendor_invoice_no: string | null;
          bill_date: string;
          amount: string;
        }>(
          `select b.doc_no::text, b.vendor_invoice_no, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date, a.amount::text
             from ap.allocation a join ap.bill b on b.id = a.bill_id where a.payment_id = $1 order by b.doc_no`,
          [id],
        )
      ).rows;
      const net = Number(h.gross) - Number(h.withholding);
      return {
        title: L('שובר תשלום לספק', 'Vendor payment voucher'),
        number: h.doc_no,
        date: h.payment_date,
        meta: h.withholding_rate
          ? [[L('שיעור ניכוי במקור', 'Withholding tax rate'), `${Number(h.withholding_rate)}%`]]
          : [],
        party: { label: L('לפקודת', 'Pay to'), name: h.name, details: partyDetails(x, h) },
        cols: [
          { label: L('חשבונית', 'Invoice') },
          { label: L('חשבונית הספק', 'Vendor invoice') },
          { label: L('תאריך', 'Date') },
          { label: L('סכום', 'Amount'), num: true },
        ],
        lines: alloc.map((a) => [
          esc(a.doc_no),
          esc(a.vendor_invoice_no ?? ''),
          ymd(a.bill_date),
          amt(a.amount),
        ]),
        totals: [
          [L('סכום ברוטו', 'Gross amount'), money(h.gross, h.currency)],
          ...(Number(h.withholding)
            ? ([
                [L('ניכוי מס במקור', 'Withholding tax'), money(-Number(h.withholding), h.currency)],
              ] as [string, string][])
            : []),
          [L('סה"כ שולם', 'Total paid'), money(net, h.currency)],
        ],
        notes: [],
        currency: h.currency,
        sign: [L('הוכן על ידי', 'Prepared by'), L('אושר על ידי', 'Approved by')],
      };
    },
  },
  'ledger.journal_entry': {
    '': async (c, companyId, id, x) => {
      const { L, amt, money } = x;
      const h = (
        await c.query<{
          entry_no: string;
          accounting_date: string;
          functional_currency: string;
          source_module: string;
          memo: string | null;
          reversal_no: string | null;
        }>(
          `select e.entry_no::text, to_char(e.accounting_date, 'YYYY-MM-DD') as accounting_date, e.functional_currency,
                  e.source_module, e.memo, (select r.entry_no::text from ledger.journal_entry r where r.id = e.reversal_of_id) as reversal_no
             from ledger.journal_entry e where e.id = $1 and e.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{
          code: string;
          name: string;
          memo: string | null;
          debit_func: string;
          credit_func: string;
        }>(
          `select a.code, ${x.nm('a')} as name, l.memo, l.debit_func::text, l.credit_func::text
             from ledger.journal_line l join ledger.account a on a.id = l.account_id
            where l.entry_id = $1 order by l.line_no`,
          [id],
        )
      ).rows;
      const dr = lines.reduce((s, l) => s + Number(l.debit_func), 0);
      const cr = lines.reduce((s, l) => s + Number(l.credit_func), 0);
      const details = L('פרטים', 'Details');
      return {
        title: L('פקודת יומן', 'Journal voucher'),
        number: h.entry_no,
        date: h.accounting_date,
        meta: [
          [L('מקור', 'Source'), h.source_module],
          ...(h.reversal_no
            ? ([[L('ביטול לפקודה', 'Reversal of entry'), h.reversal_no]] as [string, string][])
            : []),
          ...(h.memo ? ([[details, h.memo]] as [string, string][]) : []),
        ],
        party: null,
        cols: [
          { label: L('חשבון', 'Account') },
          { label: L('שם החשבון', 'Account name') },
          { label: details },
          { label: L('חובה', 'Debit'), num: true },
          { label: L('זכות', 'Credit'), num: true },
        ],
        lines: lines.map((l) => [
          esc(l.code),
          esc(l.name),
          esc(l.memo ?? ''),
          Number(l.debit_func) ? amt(l.debit_func) : '',
          Number(l.credit_func) ? amt(l.credit_func) : '',
        ]),
        totals: [
          [L('סה"כ חובה', 'Total debit'), money(dr, h.functional_currency)],
          [L('סה"כ זכות', 'Total credit'), money(cr, h.functional_currency)],
        ],
        notes: [],
        currency: h.functional_currency,
        sign: [L('רושם', 'Entered by'), L('מאשר', 'Approved by')],
      };
    },
  },
  'sub.contract': {
    '': async (c, companyId, id, x) => {
      const { L, amt, qty, money } = x;
      const h = (
        await c.query<{
          doc_no: string;
          name: string;
          start_date: string;
          end_date: string | null;
          period: string;
          currency: string;
          paused: boolean;
          customer: string;
          vat_id: string | null;
          address: string | null;
          phone: string | null;
          email: string | null;
        }>(
          `select k.doc_no::text, k.name, to_char(k.start_date, 'YYYY-MM-DD') as start_date, to_char(k.end_date, 'YYYY-MM-DD') as end_date,
                  k.period, k.currency, k.paused, ${x.nm('c')} as customer, c.vat_id, c.address, c.phone, c.email
             from sub.contract k join ar.customer c on c.id = k.customer_id where k.id = $1 and k.company_id = $2`,
          [id, companyId],
        )
      ).rows[0];
      if (!h) return null;
      const lines = (
        await c.query<{
          kind: string;
          description: string;
          quantity: string;
          unit_price: string;
          included_units: string | null;
          overage_price: string | null;
        }>(
          `select kind, description, quantity::text, unit_price::text, included_units::text, overage_price::text
             from sub.contract_line where contract_id = $1 order by line_no`,
          [id],
        )
      ).rows;
      const perPeriod = lines
        .filter((l) => l.kind !== 'usage')
        .reduce((s, l) => s + Number(l.quantity) * Number(l.unit_price), 0);
      return {
        title: L('הסכם שירות', 'Service agreement'),
        number: h.doc_no,
        date: h.start_date,
        meta: [
          [L('שם ההסכם', 'Agreement name'), h.name],
          [L('חיוב', 'Billing'), pick(x, PERIOD, h.period)],
          [
            L('תקופה', 'Term'),
            `${ymd(h.start_date)} – ${h.end_date ? ymd(h.end_date) : L('ללא הגבלה', 'Open-ended')}`,
          ],
          ...(h.paused
            ? ([[L('סטטוס', 'Status'), L('מושהה', 'Paused')]] as [string, string][])
            : []),
        ],
        party: { label: L('לקוח', 'Customer'), name: h.customer, details: partyDetails(x, h) },
        cols: [
          { label: L('רכיב', 'Component') },
          { label: L('סוג', 'Type') },
          { label: L('כמות', 'Quantity'), num: true },
          { label: L('מחיר', 'Price'), num: true },
          { label: L('כלול בחבילה', 'Included'), num: true },
          { label: L('מחיר חריגה', 'Overage price'), num: true },
        ],
        lines: lines.map((l) => [
          esc(l.description),
          esc(pick(x, LINE_KIND, l.kind)),
          qty(l.quantity),
          amt(l.unit_price),
          l.included_units ? qty(l.included_units) : '',
          amt(l.overage_price),
        ]),
        totals: [
          [
            L('חיוב קבוע לתקופה לפני מע"מ', 'Fixed charge per period before VAT'),
            money(perPeriod, h.currency),
          ],
        ],
        notes: [
          L(
            'חיובי שימוש מחושבים בסוף כל תקופה לפי השימוש בפועל.',
            'Usage charges are calculated at the end of each period from actual usage.',
          ),
        ],
        currency: h.currency,
        sign: [L('בשם הספק', 'For the supplier'), L('בשם הלקוח', 'For the customer')],
      };
    },
  },
  'ar.customer': { statement: statement('customer') },
  'ap.vendor': { statement: statement('vendor') },
};

/** What each form prints: variant key and label (for the screens and the documents page). */
export const DOCUMENTS: {
  form: string;
  variant: string;
  he: string;
  en: string;
  group: string;
}[] = [
  {
    form: 'ar.invoice',
    variant: '',
    he: 'חשבונית מס / זיכוי',
    en: 'Tax invoice / credit',
    group: 'sales',
  },
  { form: 'ar.receipt', variant: '', he: 'קבלה', en: 'Receipt', group: 'sales' },
  { form: 'sales.so', variant: 'quote', he: 'הצעת מחיר', en: 'Quote', group: 'sales' },
  { form: 'sales.so', variant: '', he: 'אישור הזמנה', en: 'Order confirmation', group: 'sales' },
  {
    form: 'sales.so',
    variant: 'proforma',
    he: 'חשבון עסקה',
    en: 'Pro-forma invoice',
    group: 'sales',
  },
  { form: 'sales.delivery', variant: '', he: 'תעודת משלוח', en: 'Delivery note', group: 'sales' },
  { form: 'sub.contract', variant: '', he: 'הסכם שירות', en: 'Service agreement', group: 'sales' },
  {
    form: 'ar.customer',
    variant: 'statement',
    he: 'כרטסת לקוח',
    en: 'Customer statement',
    group: 'sales',
  },
  { form: 'purch.po', variant: '', he: 'הזמנת רכש', en: 'Purchase order', group: 'purchasing' },
  {
    form: 'purch.receipt',
    variant: '',
    he: 'תעודת קבלת סחורה',
    en: 'Goods received note',
    group: 'purchasing',
  },
  {
    form: 'ap.bill',
    variant: '',
    he: 'רישום חשבונית ספק',
    en: 'Vendor bill voucher',
    group: 'purchasing',
  },
  {
    form: 'ap.payment',
    variant: '',
    he: 'שובר תשלום לספק',
    en: 'Payment voucher',
    group: 'purchasing',
  },
  {
    form: 'ap.vendor',
    variant: 'statement',
    he: 'כרטסת ספק',
    en: 'Vendor statement',
    group: 'purchasing',
  },
  {
    form: 'ledger.journal_entry',
    variant: '',
    he: 'פקודת יומן',
    en: 'Journal voucher',
    group: 'finance',
  },
];

/** Forms whose documents can be printed in a batch by date (table, date column, number). */
const BATCH: Record<string, { table: string; date: string; no: string }> = {
  'ar.invoice': { table: 'ar.invoice', date: 'issue_date', no: 'doc_no' },
  'ar.receipt': { table: 'ar.receipt', date: 'receipt_date', no: 'doc_no' },
  'sales.so': { table: 'sales.so', date: 'so_date', no: 'doc_no' },
  'sales.delivery': { table: 'sales.delivery', date: 'delivery_date', no: 'doc_no' },
  'purch.po': { table: 'purch.po', date: 'po_date', no: 'doc_no' },
  'purch.receipt': { table: 'purch.receipt', date: 'receipt_date', no: 'doc_no' },
  'ap.bill': { table: 'ap.bill', date: 'bill_date', no: 'doc_no' },
  'ap.payment': { table: 'ap.payment', date: 'payment_date', no: 'doc_no' },
  'ledger.journal_entry': {
    table: 'ledger.journal_entry',
    date: 'accounting_date',
    no: 'entry_no',
  },
  'sub.contract': { table: 'sub.contract', date: 'start_date', no: 'doc_no' },
};
export const BATCH_FORMS = Object.keys(BATCH);

export const printVariants = (form: string) =>
  DOCUMENTS.filter((d) => d.form === form).map((d) => ({
    variant: d.variant,
    label: { he: d.he, en: d.en },
  }));

// Logical sides (start/end) only, so the same sheet lays out right to left and left to right.
const CSS = `
:root{--a:#0f766e;--ink:#1f2937;--mut:#6b7280;--line:#e5e7eb;--soft:#f8fafc}
@page{size:A4;margin:12mm 12mm 14mm}
*{box-sizing:border-box}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;font-family:"Heebo","Assistant","Arial",sans-serif;color:var(--ink);font-size:12.5px;line-height:1.55;background:#eef0f3}
.bar{position:sticky;top:0;z-index:2;display:flex;justify-content:center;gap:8px;background:rgba(255,255,255,.92);backdrop-filter:blur(6px);border-bottom:1px solid var(--line);padding:10px}
.bar button{background:var(--a);color:#fff;border:0;border-radius:8px;padding:8px 20px;font:inherit;font-weight:600;cursor:pointer}
.sheet{position:relative;background:#fff;width:210mm;max-width:calc(100% - 32px);min-height:297mm;margin:24px auto;padding:16mm 15mm 12mm;box-shadow:0 1px 2px rgba(0,0,0,.06),0 8px 24px rgba(0,0,0,.06);display:flex;flex-direction:column;overflow:hidden}
.sheet::before{content:"";position:absolute;inset:0 0 auto 0;height:5px;background:var(--a)}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:28px}
.brand{max-width:55%;text-align:end}
.brand img{display:block;max-height:70px;max-width:220px;object-fit:contain;margin-block:0 12px;margin-inline:auto 0}
.brand .nm{font-size:17px;font-weight:700;letter-spacing:-.01em}
.brand .dt{color:var(--mut);font-size:11.5px;line-height:1.6}
.doc{text-align:start}
.doc .ty{font-size:28px;font-weight:300;letter-spacing:-.02em;line-height:1.1}
.doc .no{margin-top:4px;font-size:13px;color:var(--mut)}
.doc .no b{color:var(--ink);font-weight:600}
.mark{display:inline-block;margin-top:10px;border:1px solid var(--a);color:var(--a);border-radius:999px;padding:1px 12px;font-size:11px;font-weight:600}
.info{display:grid;grid-template-columns:1fr 1.25fr;gap:20px;margin:30px 0 22px}
.card{background:var(--soft);border-radius:10px;padding:14px 16px}
.k{color:var(--mut);font-size:11px;margin-bottom:3px}
.party .pn{font-size:15px;font-weight:600}
.party .pd{color:var(--mut);font-size:11.5px}
.meta{display:grid;grid-template-columns:auto 1fr;gap:5px 16px;align-content:start}
.meta dt{color:var(--mut);font-size:11.5px}
.meta dd{margin:0;font-weight:500}
h3{font-size:12px;font-weight:600;margin:22px 0 8px;color:var(--mut)}
table{width:100%;border-collapse:collapse}
thead th{color:var(--mut);font-weight:500;font-size:11px;text-align:start;padding:8px 10px;border-bottom:1.5px solid var(--ink)}
tbody td{padding:10px;border-bottom:1px solid var(--line);vertical-align:top}
tbody tr:last-child td{border-bottom:0}
.n{text-align:end!important;font-variant-numeric:tabular-nums;white-space:nowrap}
.empty{color:var(--mut);text-align:center;padding:18px}
.sum{display:flex;justify-content:flex-end;margin-top:14px;border-top:1px solid var(--line);padding-top:10px}
.sum .box{width:300px}
.sum .r{display:flex;justify-content:space-between;padding:4px 10px;color:var(--mut);font-variant-numeric:tabular-nums}
.sum .g{margin-top:8px;padding:12px 14px;border-radius:10px;background:color-mix(in srgb,var(--a) 10%,#fff);color:var(--ink);font-size:17px;font-weight:700;border-inline-start:4px solid var(--a)}
.notes{margin-top:24px;color:var(--mut);font-size:11.5px}
.bank{margin-top:16px;font-size:11.5px}
.bank b{font-weight:600}
.sign{display:flex;gap:36px;margin-top:44px}
.sign div{flex:1;border-top:1px solid var(--ink);padding-top:5px;color:var(--mut);font-size:11px}
footer{margin-top:auto;padding-top:22px;display:flex;justify-content:space-between;gap:20px;color:#9ca3af;font-size:10px}
footer .ft{color:var(--mut)}
.sample{position:absolute;top:42%;left:0;right:0;text-align:center;font-size:110px;font-weight:800;color:rgba(0,0,0,.04);transform:rotate(-18deg);pointer-events:none}
@media print{body{background:#fff}.bar{display:none}.sheet{width:auto;max-width:none;min-height:calc(297mm - 26mm);margin:0;padding:6mm 2mm 0;box-shadow:none;break-after:page}.sheet:last-child{break-after:auto}.sheet::before{inset:0 0 auto 0}}
`;

/** One page of a document. */
/**
 * Printed documents: only the company's logo (data: or https), the Heebo font and the print
 * button run. Nothing else loads, and the page can be framed only by ERP4 itself.
 */
const PRINT_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  'img-src data:',
  // The print button's onclick="window.print()", by its hash.
  "script-src 'unsafe-hashes' 'sha256-MguIPR6qNR8D3B+eAlK+bIRTZe8t3wkOY4B/56Me9FU='",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');
/** The same policy inside the page: the app writes prints into a window, where headers do not apply. */
const PRINT_CSP_META = PRINT_CSP.split('; ')
  .filter((d) => !d.startsWith('frame-ancestors'))
  .join('; ');
const htmlDoc = (reply: FastifyReply) =>
  reply
    .header('content-security-policy', PRINT_CSP)
    .header('x-content-type-options', 'nosniff')
    .type('text/html; charset=utf-8');

export function renderSheet(
  co: Profile,
  d: Doc,
  mark: 'original' | 'copy' | null,
  sample = false,
  lang: Lang = 'he',
): string {
  const { L } = ctx(lang);
  const head = (cols: Doc['cols']) =>
    `<thead><tr>${cols.map((c) => `<th${c.num ? ' class="n"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>`;
  const body = (cols: Doc['cols'], lines: string[][]) =>
    lines.length
      ? `<tbody>${lines.map((l) => `<tr>${l.map((x, i) => `<td${cols[i]?.num ? ' class="n"' : ''}>${x}</td>`).join('')}</tr>`).join('')}</tbody>`
      : `<tbody><tr><td class="empty" colspan="${cols.length}">${L('אין שורות', 'No lines')}</td></tr></tbody>`;
  const details = [
    co.vat_id ? `${L('עוסק מורשה', 'Licensed dealer no.')} ${esc(co.vat_id)}` : '',
    co.legal_id && co.legal_id !== co.vat_id
      ? `${L('ח.פ', 'Company no.')} ${esc(co.legal_id)}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const contact = [co.phone, co.email, co.website].filter(Boolean).map(esc).join(' · ');
  const totals = d.totals.map(
    ([k, v], i) =>
      `<div class="${i === d.totals.length - 1 ? 'g r' : 'r'}"><span>${esc(k)}</span><span>${esc(v)}</span></div>`,
  );
  return `<section class="sheet">
  ${sample ? `<div class="sample">${L('דוגמה', 'SAMPLE')}</div>` : ''}
  <header>
    <div class="doc">
      <div class="ty">${esc(d.title)}</div>
      <div class="no">${L('מספר', 'No.')} <b>${esc(d.number)}</b> · ${ymd(d.date)}</div>
      ${mark ? `<div class="mark">${mark === 'copy' ? L('העתק נאמן למקור', 'True copy of the original') : L('מקור', 'Original')}</div>` : ''}
    </div>
    <div class="brand">
      ${co.logo ? `<img src="${esc(co.logo)}" alt="">` : ''}
      <div class="nm">${esc(co.name)}</div>
      <div class="dt">${[details, co.address ? esc(co.address) : '', contact].filter(Boolean).join('<br>')}</div>
    </div>
  </header>
  <div class="info"${d.party ? '' : ' style="grid-template-columns:1fr"'}>
    <dl class="card meta"><dt>${L('תאריך', 'Date')}</dt><dd>${ymd(d.date)}</dd>${d.meta.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}${d.currency ? `<dt>${L('מטבע', 'Currency')}</dt><dd>${esc(d.currency)}</dd>` : ''}</dl>
    ${
      d.party
        ? `<div class="card party"><div class="k">${esc(d.party.label)}</div><div class="pn">${esc(d.party.name)}</div><div class="pd">${d.party.details.map(esc).join('<br>')}</div></div>`
        : ''
    }
  </div>
  <table>${head(d.cols)}${body(d.cols, d.lines)}</table>
  ${(d.sections ?? []).map((s) => `<h3>${esc(s.title)}</h3><table>${head(s.cols)}${body(s.cols, s.lines)}</table>`).join('')}
  ${totals.length ? `<div class="sum"><div class="box">${totals.join('')}</div></div>` : ''}
  ${d.bank && co.bank_details ? `<div class="bank"><b>${L('פרטים להעברה בנקאית:', 'Bank transfer details:')}</b> ${esc(co.bank_details)}</div>` : ''}
  ${d.notes.length ? `<div class="notes">${d.notes.map((n) => `<div>${esc(n)}</div>`).join('')}</div>` : ''}
  ${d.sign?.length ? `<div class="sign">${d.sign.map((s) => `<div>${esc(s)}</div>`).join('')}</div>` : ''}
  <footer><span class="ft">${co.footer ? esc(co.footer) : ''}</span><span>${d.legal ? L('מסמך ממוחשב · ', 'Computer-generated document · ') : ''}${L('הופק ב-ERP4', 'Produced with ERP4')}</span></footer>
</section>`;
}

/** A full HTML page around one or more sheets. */
export function renderPage(
  title: string,
  accent: string,
  sheets: string[],
  lang: Lang = 'he',
): string {
  const a = /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : '#0f766e';
  const { L } = ctx(lang);
  return `<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'he'}" dir="${lang === 'en' ? 'ltr' : 'rtl'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PRINT_CSP_META}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<style>${CSS.replace('--a:#0f766e', `--a:${a}`)}</style></head>
<body><div class="bar"><button onclick="window.print()">${L('הדפסה / שמירה כ-PDF', 'Print / Save as PDF')}</button></div>
${sheets.join('\n')}
</body></html>`;
}

/** Prints one document: loads it, decides original or copy (legal documents) and logs the print. */
async function printOne(
  c: PoolClient,
  companyId: string,
  form: string,
  variant: string,
  id: string,
  userId: string,
  co: Profile,
  x: Ctx,
): Promise<{ sheet: string; title: string } | null> {
  const load = Object.hasOwn(LOADERS, form) ? LOADERS[form]?.[variant] : undefined;
  if (!load || !Object.hasOwn(LOADERS[form] as object, variant)) return null;
  const doc = await load(c, companyId, id, x);
  if (!doc) return null;
  let mark: 'original' | 'copy' | null = null;
  // One original per document: the first logged print is the original, later ones are copies.
  await c.query("select pg_advisory_xact_lock(hashtext('print:' || $1))", [id]);
  const prior = await c.query(
    'select 1 from core.print_log where doc_id = $1 and form = $2 limit 1',
    [id, form],
  );
  const copy = (prior.rowCount ?? 0) > 0;
  if (doc.legal) mark = copy ? 'copy' : 'original';
  await c.query(
    'insert into core.print_log (company_id, form, doc_id, copy, printed_by) values ($1,$2,$3,$4,$5)',
    [companyId, form, id, copy, userId],
  );
  return {
    sheet: renderSheet(co, doc, mark, false, x.lang),
    title: `${doc.title} ${doc.number}`,
  };
}

/** The settings preview: a sample tax invoice in the given language. */
export function sampleDoc(lang: Lang): Doc {
  const { L, money } = ctx(lang);
  const vat = L('מע"מ', 'VAT');
  return {
    title: L('חשבונית מס', 'Tax invoice'),
    number: '10234',
    date: '2026-11-29',
    meta: [
      [L('לתשלום עד', 'Due date'), '29/12/2026'],
      [L('מספר הקצאה', 'Allocation number'), '123456789'],
    ],
    party: {
      label: L('לכבוד', 'To'),
      name: L('לקוח לדוגמה בע"מ', 'Sample Customer Ltd'),
      details: [
        `${L('ח.פ / עוסק', 'VAT / Reg. no.')} 514000000`,
        L('רחוב הדוגמה 1, תל אביב', '1 Example St, Tel Aviv'),
        '03-0000000 · billing@example.com',
      ],
    },
    cols: [
      { label: L('תיאור', 'Description') },
      { label: L('כמות', 'Quantity'), num: true },
      { label: L('מחיר יחידה', 'Unit price'), num: true },
      { label: vat, num: true },
      { label: L('סכום', 'Amount'), num: true },
    ],
    lines: [
      [L('ייעוץ והטמעה', 'Consulting and implementation'), '10', '450.00', '18%', '4,500.00'],
      [L('רישיון שנתי', 'Annual license'), '1', '2,400.00', '18%', '2,400.00'],
    ],
    totals: [
      [L('סה"כ לפני מע"מ', 'Total before VAT'), money(6900, 'ILS')],
      [vat, money(1242, 'ILS')],
      [L('סה"כ לתשלום', 'Total due'), money(8142, 'ILS')],
    ],
    notes: [],
    currency: 'ILS',
    legal: true,
    bank: true,
  };
}

const LOGO = /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const optText = (max: number) => z.string().trim().max(max).nullable().optional();

export function registerDocuments(deps: Deps): void {
  const { app, runtime } = deps;
  const companyOf = (q: unknown) => z.uuid().parse((q as { companyId?: string }).companyId);
  const langOf = (q: unknown) => LANG.parse((q as { lang?: string }).lang);
  /**
   * Printing writes (the print log decides original or copy), so a browser print must come from
   * the app itself (the X-ERP4-CSRF header), never from a link on another site. Tokens may print.
   */
  const fromApp = (req: { headers: Record<string, unknown> }) =>
    req.headers['x-erp4-csrf'] === '1' ||
    String(req.headers['authorization'] ?? '').startsWith('Bearer ');
  const loaderOf = (form: string, variant: string) =>
    Object.hasOwn(LOADERS, form) && Object.hasOwn(LOADERS[form] as object, variant)
      ? (LOADERS[form] as Record<string, Loader>)[variant]
      : undefined;

  // One document: GET /v1/print/<form>/<id>?companyId=…&variant=…&lang=he|en
  app.get<{ Params: { form: string; id: string } }>('/v1/print/:form/:id', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const variant = z
      .string()
      .regex(/^[a-z]{0,20}$/)
      .parse((req.query as { variant?: string }).variant ?? '');
    if (!loaderOf(req.params.form, variant))
      return reply.code(404).send({ error: 'not_printable' });
    if (!fromApp(req))
      return reply.code(403).send({ error: 'forbidden', message: 'print from the app' });
    const id = z.uuid().parse(req.params.id);
    const companyId = companyOf(req.query);
    const x = ctx(langOf(req.query));
    if (!inCompany(actor.companyIds, companyId))
      return reply.code(403).send({ error: 'forbidden' });
    const out = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: [companyId] },
      async (c) => {
        const co = await profile(c, companyId, x);
        if (!co) return null;
        const one = await printOne(c, companyId, req.params.form, variant, id, actor.userId, co, x);
        return one ? renderPage(one.title, co.accent, [one.sheet], x.lang) : null;
      },
    );
    if (!out) return reply.code(404).send({ error: 'not_found' });
    return htmlDoc(reply).send(out);
  });

  // A batch by date: GET /v1/print/<form>?companyId=…&from=…&to=…&variant=…&lang=… (up to 200 documents).
  app.get<{ Params: { form: string } }>('/v1/print/:form', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const b = Object.hasOwn(BATCH, req.params.form) ? BATCH[req.params.form] : undefined;
    const q = z
      .object({
        companyId: z.uuid(),
        from: z.iso.date(),
        to: z.iso.date(),
        variant: z
          .string()
          .regex(/^[a-z]{0,20}$/)
          .default(''),
        lang: LANG,
      })
      .parse(req.query);
    if (!b || !loaderOf(req.params.form, q.variant))
      return reply.code(404).send({ error: 'not_printable' });
    if (!fromApp(req))
      return reply.code(403).send({ error: 'forbidden', message: 'print from the app' });
    if (!inCompany(actor.companyIds, q.companyId))
      return reply.code(403).send({ error: 'forbidden' });
    const x = ctx(q.lang);
    const out = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: [q.companyId] },
      async (c) => {
        const co = await profile(c, q.companyId, x);
        if (!co) return null;
        const ids = (
          await c.query<{ id: string }>(
            `select id from ${b.table} where company_id = $1 and ${b.date} between $2 and $3 order by ${b.no} limit 200`,
            [q.companyId, q.from, q.to],
          )
        ).rows;
        const sheets: string[] = [];
        for (const r of ids) {
          const one = await printOne(
            c,
            q.companyId,
            req.params.form,
            q.variant,
            r.id,
            actor.userId,
            co,
            x,
          );
          if (one) sheets.push(one.sheet);
        }
        return { co, sheets };
      },
    );
    if (!out) return reply.code(404).send({ error: 'not_found' });
    if (!out.sheets.length) return reply.code(404).send({ error: 'no_documents' });
    return htmlDoc(reply).send(
      renderPage(`${req.params.form} ${q.from}–${q.to}`, out.co.accent, out.sheets, q.lang),
    );
  });

  // A sample invoice with the company's look (the settings preview). Not a document: not logged.
  app.get('/v1/documents/sample', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const companyId = companyOf(req.query);
    const x = ctx(langOf(req.query));
    if (!inCompany(actor.companyIds, companyId))
      return reply.code(403).send({ error: 'forbidden' });
    const co = await withSession(
      runtime,
      { principalId: actor.userId, companyIds: [companyId] },
      (c) => profile(c, companyId, x),
    );
    if (!co) return reply.code(404).send({ error: 'not_found' });
    return htmlDoc(reply).send(
      renderPage(
        x.L('דוגמה', 'Sample'),
        co.accent,
        [renderSheet(co, sampleDoc(x.lang), 'original', true, x.lang)],
        x.lang,
      ),
    );
  });

  defineQuery(deps, {
    name: 'doc.catalog',
    module: 'docs',
    summary: 'Every document type the ERP prints, with the forms that can be printed in a batch.',
    path: '/v1/documents',
    run: async () => ({ documents: DOCUMENTS, batch: BATCH_FORMS }),
  });

  defineQuery(deps, {
    name: 'doc.profile',
    module: 'docs',
    summary: "The company's document look: logo, colour, address, contact, footer, bank details.",
    path: '/v1/documents/profile',
    run: async (c, p) => {
      const r = (
        await c.query(
          `select address, phone, email, website, logo, coalesce(accent, '#0f766e') as accent, footer, bank_details
             from core.company co left join core.company_profile p on p.company_id = co.id where co.id = $1`,
          [p.companyId],
        )
      ).rows[0];
      return r ?? null;
    },
  });

  defineCommand(deps, {
    name: 'doc.saveProfile',
    module: 'docs',
    summary:
      "Save the company's document look (owner only): logo (data URL), accent colour, address, contact, footer and bank details.",
    input: z.object({
      companyId: z.uuid(),
      address: optText(300),
      phone: optText(40),
      email: optText(200),
      website: optText(200),
      logo: z.string().max(700_000).regex(LOGO).nullable().optional(),
      accent: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      footer: optText(500),
      bankDetails: optText(300),
    }),
    operationKey: false,
    entity: 'core.company_profile',
    handle: async (c, x, by) => {
      const owner = await c.query(
        `select 1 from core.user_role ur join core.role r on r.id = ur.role_id
          where ur.user_id = $1 and r.key = 'owner' and ur.company_id = $2 limit 1`,
        [by, x.companyId],
      );
      if (!owner.rowCount)
        throw Object.assign(new Error('only the company owner sets the document look'), {
          statusCode: 403,
        });
      const cols: [string, unknown][] = [
        ['address', x.address],
        ['phone', x.phone],
        ['email', x.email],
        ['website', x.website],
        ['logo', x.logo],
        ['accent', x.accent],
        ['footer', x.footer],
        ['bank_details', x.bankDetails],
      ];
      const set = cols.filter(([, v]) => v !== undefined).map(([k, v]) => [k, v === '' ? null : v]);
      await c.query(
        `insert into core.company_profile (company_id, updated_by) values ($1, $2)
         on conflict (company_id) do update set updated_by = $2, updated_at = now()`,
        [x.companyId, by],
      );
      if (set.length)
        await c.query(
          `update core.company_profile set ${set.map(([k], i) => `${k as string} = $${i + 2}`).join(', ')} where company_id = $1`,
          [x.companyId, ...set.map(([, v]) => v)],
        );
      return { companyId: x.companyId };
    },
    recordId: (r) => r.companyId,
    // The audit keeps a fingerprint of the logo, not the image.
    after: (_r, x) => ({
      ...x,
      logo:
        typeof x.logo === 'string'
          ? `sha256:${createHash('sha256').update(x.logo).digest('hex').slice(0, 16)}`
          : x.logo,
    }),
  });
}
