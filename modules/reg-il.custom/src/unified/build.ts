import { randomInt } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';
import { encodeIso88598 } from './encoding.ts';
import { docNumber, record, UnifiedFileError, type RecordType, type Values } from './records.ts';
import { zip } from './zip.ts';

/**
 * Builds the unified file (מבנה אחיד 1.31) for a company and date range: INI.TXT and
 * BKMVDATA.TXT in ISO-8859-8 with CRLF, the OPENFRMT path, and a ZIP for the user.
 * Spec: docs/regulation/il/unified-file-131.md. Multi-year software (1011 = 2), double entry.
 */

const CONSTANT = '&OF1.31&'; // [VERIFY] §2.1 field 1005
/** Payment method codes, D120 field 1306 (§4.2). */
const PAYMENT_CODE: Record<string, number> = {
  cash: 1,
  cheque: 2,
  credit_card: 3,
  bank_transfer: 4,
  standing_order: 8,
  other: 9,
};
const ymd = (d: string | Date) =>
  (typeof d === 'string' ? d : d.toISOString().slice(0, 10)).replace(/-/g, '').slice(0, 8);
const TYPE_HE: Record<string, string> = {
  asset: 'נכסים',
  liability: 'התחייבויות',
  equity: 'הון',
  income: 'הכנסות',
  expense: 'הוצאות',
};

export interface UnifiedOptions {
  from: string;
  to: string;
  now?: Date;
  /** Software identity (A000 1006-1010). The maker's VAT number waits for ERP4's registration [VERIFY]. */
  software?: {
    registration: string;
    name: string;
    edition: string;
    makerVat: string;
    makerName: string;
  };
}

export interface UnifiedFile {
  path: string;
  ini: Buffer;
  bkmvdata: Buffer;
  zip: Buffer;
  counts: Record<string, number>;
}

export async function buildUnifiedFile(
  c: PoolClient,
  companyId: string,
  o: UnifiedOptions,
): Promise<UnifiedFile> {
  const now = o.now ?? new Date();
  const s = (
    await c.query<{ vat_number: string; software_number: string }>(
      'select vat_number, software_number from regil.settings where company_id = $1',
      [companyId],
    )
  ).rows[0];
  if (!s)
    throw new UnifiedFileError(
      'set up the Israeli regulation pack first (dealer and software numbers)',
    );
  const co = (
    await c.query<{ name_he: string; functional_currency: string }>(
      `select c.name_he, coalesce(ls.functional_currency, 'ILS') as functional_currency from core.company c
         left join ledger.company_settings ls on ls.company_id = c.id where c.id = $1`,
      [companyId],
    )
  ).rows[0];
  if (!co) throw new UnifiedFileError('company not found');
  const vat = s.vat_number;
  const sw = o.software ?? {
    registration: s.software_number.slice(-8),
    name: 'ERP4',
    edition: '1.0',
    makerVat: process.env['ERP4_MAKER_VAT'] ?? '000000000',
    makerName: 'ERP4',
  };
  const primaryId =
    String(randomInt(1, 9)) + Array.from({ length: 14 }, () => randomInt(0, 10)).join('');
  const lines: string[] = [];
  const counts: Record<string, number> = {};
  const add = (type: RecordType, v: Values) => {
    const recNo = lines.length + 1;
    const start = recordStart[type];
    lines.push(record(type, { ...v, [start.code]: type, [start.no]: recNo, [start.vat]: vat }));
    counts[type] = (counts[type] ?? 0) + 1;
  };

  add('A100', { 1103: primaryId, 1104: CONSTANT });

  // ---- Accounts (B110) and journal lines (B100) ----
  const accounts = await c.query<{
    id: string;
    code: string;
    name_he: string;
    type: string;
    is_control: boolean;
  }>(
    'select id, code, name_he, type, is_control from ledger.account where company_id = $1 order by code',
    [companyId],
  );
  const customers = await c.query<{
    id: string;
    code: string;
    name_he: string;
    vat_id: string | null;
  }>('select id, code, name_he, vat_id from ar.customer where company_id = $1 order by code', [
    companyId,
  ]);
  const vendors = await c
    .query<{ id: string; code: string; name_he: string; vat_id: string | null }>(
      'select id, code, name_he, vat_id from ap.vendor where company_id = $1 order by code',
      [companyId],
    )
    .catch(() => ({
      rows: [] as { id: string; code: string; name_he: string; vat_id: string | null }[],
    }));
  const custKey = (code: string) => `C${code}`.slice(0, 15);
  const vendKey = (code: string) => `V${code}`.slice(0, 15);
  const acctById = new Map(accounts.rows.map((a) => [a.id, a]));
  const custById = new Map(customers.rows.map((x) => [x.id, x]));
  const vendById = new Map(vendors.rows.map((x) => [x.id, x]));
  // A control-account line that names a customer or vendor belongs to that partner's account.
  const keyOf = (l: {
    account_id: string;
    partner_type: string | null;
    partner_id: string | null;
  }) => {
    const a = acctById.get(l.account_id);
    if (
      a?.is_control &&
      l.partner_type === 'customer' &&
      l.partner_id &&
      custById.has(l.partner_id)
    )
      return custKey((custById.get(l.partner_id) as { code: string }).code);
    if (a?.is_control && l.partner_type === 'vendor' && l.partner_id && vendById.has(l.partner_id))
      return vendKey((vendById.get(l.partner_id) as { code: string }).code);
    return (a?.code ?? '?').slice(0, 15);
  };
  const jl = await c.query<{
    entry_no: string;
    line_no: number;
    accounting_date: string;
    posted_on: string;
    source_doc_id: string;
    source_doc_type: string;
    memo: string | null;
    account_id: string;
    partner_type: string | null;
    partner_id: string | null;
    debit_func: string;
    credit_func: string;
    debit_txn: string;
    credit_txn: string;
    txn_currency: string;
    in_range: boolean;
    ref_no: string | null;
    ref_type: number | null;
  }>(
    `select ref.ref_no, ref.ref_type, e.entry_no::text, l.line_no, to_char(e.accounting_date, 'YYYY-MM-DD') as accounting_date, to_char(e.posted_at, 'YYYY-MM-DD') as posted_on,
            e.source_doc_id, e.source_doc_type, coalesce(l.memo, e.memo) as memo, l.account_id, l.partner_type, l.partner_id,
            l.debit_func, l.credit_func, l.debit_txn, l.credit_txn, l.txn_currency, e.accounting_date >= $2::date as in_range
       from ledger.journal_line l join ledger.journal_entry e on e.id = l.entry_id
       -- The reference document's own number and Appendix 1 type (1357/1358, check 216).
       left join lateral (
         select d.doc_no::text as ref_no, d.t as ref_type from (
           select i.doc_no, case i.doc_type when 'credit_note' then 330 else 305 end as t
             from ar.invoice i where e.source_module = 'ar' and e.source_doc_type in ('invoice', 'credit_note') and i.id::text = e.source_doc_id
           union all select r.doc_no, 400 from ar.receipt r where e.source_module = 'ar' and e.source_doc_type = 'receipt' and r.id::text = e.source_doc_id
           union all select b.doc_no, 700 from ap.bill b where e.source_module = 'ap' and e.source_doc_type = 'vendor_bill' and b.id::text = e.source_doc_id
           union all select p.doc_no, null from ap.payment p where e.source_module = 'ap' and e.source_doc_type = 'payment' and p.id::text = e.source_doc_id
           union all select d.doc_no, 200 from sales.delivery d where e.source_module = 'sales' and e.source_doc_type = 'delivery' and d.id::text = e.source_doc_id
           union all select g.doc_no, 600 from purch.receipt g where e.source_module = 'purchasing' and e.source_doc_type = 'receipt' and g.id::text = e.source_doc_id
         ) d limit 1
       ) ref on true
      where l.company_id = $1 and e.accounting_date <= $3::date
      order by e.entry_no, l.line_no`,
    [companyId, o.from, o.to],
  );
  const opening = new Map<string, Decimal>();
  const dr = new Map<string, Decimal>();
  const cr = new Map<string, Decimal>();
  const lineNo = new Map<string, number>();
  for (const l of jl.rows) {
    const key = keyOf(l);
    const d = new Decimal(l.debit_func);
    const k = new Decimal(l.credit_func);
    if (!l.in_range) {
      opening.set(key, (opening.get(key) ?? new Decimal(0)).plus(d).minus(k));
      continue;
    }
    dr.set(key, (dr.get(key) ?? new Decimal(0)).plus(d));
    cr.set(key, (cr.get(key) ?? new Decimal(0)).plus(k));
    const n = (lineNo.get(l.entry_no) ?? 0) + 1;
    lineNo.set(l.entry_no, n);
    const foreign = l.txn_currency !== co.functional_currency;
    add('B100', {
      1353: l.entry_no,
      1354: n,
      1356: l.source_doc_type,
      1357: l.ref_no ? docNumber('', l.ref_no) : '',
      ...(l.ref_type ? { 1358: l.ref_type } : {}),
      1361: l.memo ?? '',
      1362: ymd(l.accounting_date),
      1363: ymd(l.accounting_date),
      1364: key,
      1366: d.gt(0) ? 1 : 2,
      1367: foreign ? l.txn_currency : '',
      1368: d.gt(0) ? d : k,
      1369: foreign ? new Decimal(d.gt(0) ? l.debit_txn : l.credit_txn) : 0,
      1375: ymd(l.posted_on),
    });
  }
  const b110 = (
    key: string,
    name: string,
    tbCode: string,
    tbName: string,
    partnerVat?: string | null,
  ) =>
    add('B110', {
      1403: key,
      1404: name,
      1405: tbCode,
      1406: tbName,
      1414: opening.get(key) ?? 0,
      1415: dr.get(key) ?? 0,
      1416: cr.get(key) ?? 0,
      1419: partnerVat && /^\d{1,9}$/.test(partnerVat) ? partnerVat : '',
    });
  for (const a of accounts.rows)
    b110(a.code.slice(0, 15), a.name_he, a.type.toUpperCase(), TYPE_HE[a.type] ?? a.type);
  for (const x of customers.rows) b110(custKey(x.code), x.name_he, 'AR', 'לקוחות', x.vat_id);
  for (const x of vendors.rows) b110(vendKey(x.code), x.name_he, 'AP', 'ספקים', x.vat_id);

  // ---- Documents (C100, D110, D120) ----
  let link = 0;
  const c100 = (v: Values) => {
    link++;
    add('C100', { ...v, 1234: link });
    return link;
  };
  const invoices = await c.query<{
    id: string;
    doc_type: string;
    doc_no: string;
    issue_date: string;
    created_on: string;
    created_time: string;
    customer_id: string;
    currency: string;
    rate: string;
    subtotal: string;
    vat_amount: string;
    total: string;
    total_func: string;
  }>(
    `select id, doc_type, doc_no::text, to_char(issue_date, 'YYYY-MM-DD') as issue_date, to_char(created_at, 'YYYY-MM-DD') as created_on,
            to_char(created_at, 'HH24MI') as created_time, customer_id, currency, rate, subtotal, vat_amount, total, total_func
       from ar.invoice where company_id = $1 and doc_type in ('tax_invoice', 'credit_note') and issue_date between $2 and $3
      order by doc_type, doc_no`,
    [companyId, o.from, o.to],
  );
  for (const i of invoices.rows) {
    const type = i.doc_type === 'credit_note' ? 330 : 305;
    const no = docNumber('', i.doc_no);
    const rate = new Decimal(i.rate);
    const cust = custById.get(i.customer_id);
    const net = new Decimal(i.subtotal).times(rate).toDecimalPlaces(2);
    const foreign = i.currency !== co.functional_currency;
    const l = c100({
      1203: type,
      1204: no,
      1205: ymd(i.created_on),
      1206: i.created_time,
      1207: cust?.name_he ?? '',
      1215: cust?.vat_id && /^\d{1,9}$/.test(cust.vat_id) ? cust.vat_id : '',
      1217: foreign ? i.total : 0,
      1218: foreign ? i.currency : '',
      1219: net,
      1220: 0,
      1221: net,
      1222: new Decimal(i.total_func).minus(net),
      1223: i.total_func,
      1225: cust ? custKey(cust.code) : '',
      1230: ymd(i.issue_date),
    });
    const il = await c.query<{
      line_no: number;
      description: string;
      quantity: string;
      unit_price: string;
      line_net: string;
      tax_rate: string;
    }>(
      'select line_no, description, quantity, unit_price, line_net, tax_rate from ar.invoice_line where invoice_id = $1 order by line_no',
      [i.id],
    );
    for (const x of il.rows)
      add('D110', {
        1253: type,
        1254: no,
        1255: x.line_no,
        1258: 3,
        1260: x.description,
        1263: 'יחידה',
        1264: x.quantity,
        1265: new Decimal(x.unit_price).times(rate),
        1266: 0,
        1267: new Decimal(x.line_net).times(rate),
        1268: x.tax_rate,
        1272: ymd(i.issue_date),
        1273: l,
      });
  }
  const receipts = await c.query<{
    doc_no: string;
    receipt_date: string;
    created_on: string;
    customer_id: string;
    amount: string;
    rate: string;
    payment_method: string;
    cheque: {
      bank: string;
      branch: string;
      account: string;
      number: string;
      dueDate: string;
    } | null;
  }>(
    `select doc_no::text, to_char(receipt_date, 'YYYY-MM-DD') as receipt_date, to_char(created_at, 'YYYY-MM-DD') as created_on, customer_id, amount, rate, payment_method, cheque
       from ar.receipt where company_id = $1 and receipt_date between $2 and $3 order by doc_no`,
    [companyId, o.from, o.to],
  );
  for (const r of receipts.rows) {
    const no = docNumber('', r.doc_no);
    const cust = custById.get(r.customer_id);
    const amt = new Decimal(r.amount).times(r.rate).toDecimalPlaces(2);
    const l = c100({
      1203: 400,
      1204: no,
      1205: ymd(r.created_on),
      1207: cust?.name_he ?? '',
      1215: cust?.vat_id && /^\d{1,9}$/.test(cust.vat_id) ? cust.vat_id : '',
      1219: amt,
      1221: amt,
      1223: amt,
      1225: cust ? custKey(cust.code) : '',
      1230: ymd(r.receipt_date),
    });
    const ch = r.payment_method === 'cheque' ? r.cheque : null;
    add('D120', {
      1303: 400,
      1304: no,
      1305: 1,
      1306: PAYMENT_CODE[r.payment_method] ?? 9,
      1307: ch?.bank ?? '',
      1308: ch?.branch ?? '',
      1309: ch?.account ?? '',
      1310: ch?.number ?? '',
      1311: ch ? ymd(ch.dueDate) : '',
      1312: amt,
      1322: ymd(r.receipt_date),
      1323: l,
    });
  }
  const bills = await c.query<{
    id: string;
    doc_no: string;
    vendor_invoice_no: string;
    bill_date: string;
    created_on: string;
    vendor_id: string;
    rate: string;
    subtotal: string;
    total_func: string;
    is_opening: boolean;
  }>(
    `select id, doc_no::text, vendor_invoice_no, to_char(bill_date, 'YYYY-MM-DD') as bill_date, to_char(created_at, 'YYYY-MM-DD') as created_on,
            vendor_id, rate, subtotal, total_func, is_opening
       from ap.bill where company_id = $1 and not is_opening and bill_date between $2 and $3 order by doc_no`,
    [companyId, o.from, o.to],
  );
  for (const b of bills.rows) {
    const no = docNumber('', b.doc_no);
    const v = vendById.get(b.vendor_id);
    const net = new Decimal(b.subtotal).times(b.rate).toDecimalPlaces(2);
    const l = c100({
      1203: 700,
      1204: no,
      1205: ymd(b.created_on),
      1207: v?.name_he ?? '',
      1215: v?.vat_id && /^\d{1,9}$/.test(v.vat_id) ? v.vat_id : '',
      1219: net,
      1221: net,
      1222: new Decimal(b.total_func).minus(net),
      1223: b.total_func,
      1225: v ? vendKey(v.code) : '',
      1226: b.vendor_invoice_no,
      1230: ymd(b.bill_date),
    });
    const bl = await c.query<{
      line_no: number;
      description: string;
      amount: string;
      tax_rate: string;
    }>(
      'select line_no, description, amount, tax_rate from ap.bill_line where bill_id = $1 order by line_no',
      [b.id],
    );
    for (const x of bl.rows) {
      const amt = new Decimal(x.amount).times(b.rate);
      add('D110', {
        1253: 700,
        1254: no,
        1255: x.line_no,
        1258: 3,
        1260: x.description,
        1263: 'יחידה',
        1264: 1,
        1265: amt,
        1266: 0,
        1267: amt,
        1268: x.tax_rate,
        1272: ymd(b.bill_date),
        1273: l,
      });
    }
  }

  // ---- Deliveries (200) and purchase orders (500), lines with item codes ----
  const deliveries = await c.query<{
    id: string;
    doc_no: string;
    delivery_date: string;
    created_on: string;
    customer_id: string;
  }>(
    `select d.id, d.doc_no::text, to_char(d.delivery_date, 'YYYY-MM-DD') as delivery_date, to_char(d.created_at, 'YYYY-MM-DD') as created_on, s.customer_id
         from sales.delivery d join sales.so s on s.id = d.so_id
        where d.company_id = $1 and d.delivery_date between $2 and $3 order by d.doc_no`,
    [companyId, o.from, o.to],
  );
  for (const d of deliveries.rows) {
    const no = docNumber('', d.doc_no);
    const cust = custById.get(d.customer_id);
    const dl = await c.query<{
      sku: string;
      name_he: string;
      uom: string;
      qty: string;
      unit_price: string;
      tax_rate: string | null;
    }>(
      `select i.sku, i.name_he, i.uom, l.qty, sl.unit_price,
              (select r.rate from tax.tax_code r where r.company_id = $2 and r.code = sl.tax_code order by r.valid_from desc limit 1) as tax_rate
         from sales.delivery_line l join sales.so_line sl on sl.id = l.so_line_id join inv.item i on i.id = sl.item_id
        where l.delivery_id = $1`,
      [d.id, companyId],
    );
    const net = dl.rows.reduce(
      (t, x) => t.plus(new Decimal(x.qty).times(x.unit_price)),
      new Decimal(0),
    );
    const l = c100({
      1203: 200,
      1204: no,
      1205: ymd(d.created_on),
      1207: cust?.name_he ?? '',
      1215: cust?.vat_id && /^\d{1,9}$/.test(cust.vat_id) ? cust.vat_id : '',
      1219: net,
      1221: net,
      1225: cust ? custKey(cust.code) : '',
      1230: ymd(d.delivery_date),
    });
    for (const [k, x] of dl.rows.entries())
      add('D110', {
        1253: 200,
        1254: no,
        1255: k + 1,
        1258: 2,
        1259: x.sku,
        1260: x.name_he,
        1263: x.uom === 'unit' ? 'יחידה' : x.uom,
        1264: x.qty,
        1265: x.unit_price,
        1266: 0,
        1267: new Decimal(x.qty).times(x.unit_price),
        1268: x.tax_rate ?? 0,
        1272: ymd(d.delivery_date),
        1273: l,
      });
  }
  const pos = await c.query<{
    id: string;
    doc_no: string;
    po_date: string;
    created_on: string;
    vendor_id: string;
    currency: string;
  }>(
    `select id, doc_no::text, to_char(po_date, 'YYYY-MM-DD') as po_date, to_char(created_at, 'YYYY-MM-DD') as created_on, vendor_id, currency
         from purch.po where company_id = $1 and po_date between $2 and $3 order by doc_no`,
    [companyId, o.from, o.to],
  );
  for (const p of pos.rows) {
    const no = docNumber('', p.doc_no);
    const v = vendById.get(p.vendor_id);
    const pl = await c.query<{
      line_no: number;
      sku: string;
      name_he: string;
      uom: string;
      qty: string;
      unit_price: string;
    }>(
      `select l.line_no, i.sku, i.name_he, i.uom, l.qty, l.unit_price from purch.po_line l join inv.item i on i.id = l.item_id
        where l.po_id = $1 order by l.line_no`,
      [p.id],
    );
    const foreign = p.currency !== co.functional_currency;
    const net = pl.rows.reduce(
      (t, x) => t.plus(new Decimal(x.qty).times(x.unit_price)),
      new Decimal(0),
    );
    const l = c100({
      1203: 500,
      1204: no,
      1205: ymd(p.created_on),
      1207: v?.name_he ?? '',
      1215: v?.vat_id && /^\d{1,9}$/.test(v.vat_id) ? v.vat_id : '',
      // A purchase order in foreign currency is shown in that currency (no rate until receipt).
      1217: foreign ? net : 0,
      1218: foreign ? p.currency : '',
      1219: foreign ? 0 : net,
      1221: foreign ? 0 : net,
      1225: v ? vendKey(v.code) : '',
      1230: ymd(p.po_date),
    });
    for (const x of pl.rows)
      add('D110', {
        1253: 500,
        1254: no,
        1255: x.line_no,
        1258: 2,
        1259: x.sku,
        1260: x.name_he,
        1263: x.uom === 'unit' ? 'יחידה' : x.uom,
        1264: x.qty,
        1265: foreign ? 0 : x.unit_price,
        1266: 0,
        1267: foreign ? 0 : new Decimal(x.qty).times(x.unit_price),
        1268: 0,
        1272: ymd(p.po_date),
        1273: l,
      });
  }

  // ---- Stock documents: opening (800), goods receipts (600), transfers (830), counts (840),
  // production in/out (900/910). Sales deliveries are exported above as 200.
  const moves = await c.query<{
    move_type: string;
    source_doc_type: string;
    source_doc_id: string;
    move_date: string;
    sku: string;
    name_he: string;
    uom: string;
    qty: string;
    value: string;
  }>(
    `select m.move_type, m.source_doc_type, m.source_doc_id, to_char(m.move_date, 'YYYY-MM-DD') as move_date,
            i.sku, i.name_he, i.uom, m.qty, m.value
       from inv.move m join inv.item i on i.id = m.item_id
      where m.company_id = $1 and m.move_date between $2 and $3 and m.move_type <> 'cost_adjust' and m.move_type <> 'issue'
      order by m.move_date, m.created_at`,
    [companyId, o.from, o.to],
  );
  const stockCode = (m: { move_type: string; source_doc_type: string }) =>
    m.source_doc_type === 'opening'
      ? 800
      : m.move_type === 'receipt'
        ? 600
        : m.move_type.startsWith('transfer')
          ? 830
          : m.move_type.startsWith('adjust')
            ? 840
            : m.move_type === 'assembly_in'
              ? 900
              : m.move_type === 'assembly_out'
                ? 910
                : 0;
  const groups = new Map<
    string,
    { code: number; date: string; ref: string; lines: typeof moves.rows }
  >();
  for (const m of moves.rows) {
    const code = stockCode(m);
    if (!code) continue;
    // Transfers list only the receiving side (one line per item moved).
    if (code === 830 && m.move_type === 'transfer_out') continue;
    const k = `${code}|${m.source_doc_id}`;
    const g = groups.get(k) ?? { code, date: m.move_date, ref: m.source_doc_id, lines: [] };
    g.lines.push(m);
    groups.set(k, g);
  }
  let stockSeq = 0;
  for (const g of groups.values()) {
    stockSeq++;
    const ref = g.ref.replace(/\D/g, '') || String(stockSeq);
    const no = docNumber('INV', ref.slice(-17));
    const l = c100({ 1203: g.code, 1204: no, 1205: ymd(g.date), 1230: ymd(g.date) });
    for (const [k, x] of g.lines.entries()) {
      const q = new Decimal(x.qty).abs();
      add('D110', {
        1253: g.code,
        1254: no,
        1255: k + 1,
        1258: 2,
        1259: x.sku,
        1260: x.name_he,
        1263: x.uom === 'unit' ? 'יחידה' : x.uom,
        1264: q,
        1265: q.gt(0) ? new Decimal(x.value).abs().dividedBy(q) : 0,
        1266: 0,
        1267: new Decimal(x.value).abs(),
        1268: 0,
        1272: ymd(g.date),
        1273: l,
      });
    }
  }

  // ---- Items (M100) ----
  const items = await c.query<{
    sku: string;
    name_he: string;
    uom: string;
    opening: string;
    qty_in: string;
    qty_out: string;
    qty: string;
    value: string;
  }>(
    `select i.sku, i.name_he, i.uom,
            coalesce((select sum(m.qty) from inv.move m where m.item_id = i.id and m.move_date < $2::date), 0) as opening,
            coalesce((select sum(m.qty) from inv.move m where m.item_id = i.id and m.qty > 0 and m.move_date between $2 and $3), 0) as qty_in,
            coalesce((select -sum(m.qty) from inv.move m where m.item_id = i.id and m.qty < 0 and m.move_date between $2 and $3), 0) as qty_out,
            coalesce((select sum(p.qty) from inv.position p where p.item_id = i.id), 0) as qty,
            coalesce((select sum(p.value) from inv.position p where p.item_id = i.id), 0) as value
       from inv.item i where i.company_id = $1 and i.kind <> 'service' order by i.sku`,
    [companyId, o.from, o.to],
  );
  for (const it of items.rows) {
    const q = new Decimal(it.qty);
    add('M100', {
      1455: it.sku,
      1456: it.name_he,
      1459: it.uom === 'unit' ? 'יחידה' : it.uom,
      1460: it.opening,
      1461: it.qty_in,
      1462: it.qty_out,
      1463: q.gt(0) ? new Decimal(it.value).dividedBy(q) : 0,
    });
  }

  // Z900 counts every record, itself included.
  const total = lines.length + 1;
  add('Z900', { 1153: primaryId, 1154: CONSTANT, 1155: total });

  const yy = String(now.getFullYear()).slice(-2);
  const stamp = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const path = `OPENFRMT\\${vat.slice(0, 8)}.${yy}\\${stamp}`;
  const ini = [
    record('A000', {
      1000: 'A000',
      1002: total,
      1003: vat,
      1004: primaryId,
      1005: CONSTANT,
      1006: sw.registration,
      1007: sw.name,
      1008: sw.edition,
      1009: sw.makerVat,
      1010: sw.makerName,
      1011: 2,
      1012: path,
      1013: 2,
      1014: 1,
      1018: co.name_he,
      1024: ymd(o.from),
      1025: ymd(o.to),
      1026: ymd(now),
      1027: `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`,
      1028: 0,
      1029: 1,
      1030: 'zip',
      1032: co.functional_currency,
      1034: 0,
    }),
    ...(['B100', 'B110', 'C100', 'D110', 'D120', 'M100'] as const)
      .filter((t) => counts[t])
      .map((t) => record('SUMMARY', { 1050: t, 1051: counts[t] })),
  ];
  const crlf = (xs: string[]) => encodeIso88598(xs.map((x) => `${x}\r\n`).join(''));
  const iniBuf = crlf(ini);
  const bkm = crlf(lines);
  const folder = path.replace(/\\/g, '/');
  const out = zip(
    [
      { name: `${folder}/INI.TXT`, data: iniBuf },
      { name: `${folder}/BKMVDATA.zip`, data: zip([{ name: 'BKMVDATA.TXT', data: bkm }], now) },
    ],
    now,
  );
  return { path, ini: iniBuf, bkmvdata: bkm, zip: out, counts: { ...counts, total } };
}

/** Field numbers of the common record start (code, running number, VAT number) per type. */
const recordStart: Record<RecordType, { code: number; no: number; vat: number }> = {
  A000: { code: 1000, no: 1001, vat: 1003 },
  SUMMARY: { code: 1050, no: 1051, vat: 1051 },
  A100: { code: 1100, no: 1101, vat: 1102 },
  Z900: { code: 1150, no: 1151, vat: 1152 },
  C100: { code: 1200, no: 1201, vat: 1202 },
  D110: { code: 1250, no: 1251, vat: 1252 },
  D120: { code: 1300, no: 1301, vat: 1302 },
  B100: { code: 1350, no: 1351, vat: 1352 },
  B110: { code: 1400, no: 1401, vat: 1402 },
  M100: { code: 1450, no: 1451, vat: 1452 },
};
