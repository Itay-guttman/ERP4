import { Decimal } from 'decimal.js';
import type { PoolClient } from 'pg';

/**
 * PCN874, the VAT detailed report (docs/regulation/il/pcn874.md). One file per period: an O
 * header that equals the periodic return, transaction records (S/L sales, T inputs), and an X
 * closing record. Fixed width (O 131, transactions 60, X 10 [VERIFY derived]), whole shekels,
 * separate +/- sign fields, digits only, CRLF [VERIFY].
 */

export class Pcn874Error extends Error {}

const n = (v: Decimal.Value, len: number, field: string) => {
  const s = new Decimal(v).abs().toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  if (s.length > len) throw new Pcn874Error(`${field}: ${s} does not fit ${len} digits`);
  return s.padStart(len, '0');
};
const digits = (v: string | null | undefined, len: number) =>
  (v ?? '').replace(/\D/g, '').slice(-len).padStart(len, '0');
const shekel = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

export interface Pcn874 {
  text: string;
  header: {
    period: string;
    taxableSales: string;
    salesVat: string;
    exemptSales: string;
    otherInputVat: string;
    equipmentInputVat: string;
    toPay: string;
    salesRecords: number;
    inputRecords: number;
  };
  warnings: string[];
}

export async function buildPcn874(
  c: PoolClient,
  companyId: string,
  period: string,
  created = new Date(),
): Promise<Pcn874> {
  if (!/^\d{4}(0[1-9]|1[0-2])$/.test(period)) throw new Pcn874Error('period must be YYYYMM');
  const s = (
    await c.query<{ vat_number: string }>(
      'select vat_number from regil.settings where company_id = $1',
      [companyId],
    )
  ).rows[0];
  if (!s) throw new Pcn874Error('set up the Israeli regulation pack first (dealer number)');
  const from = `${period.slice(0, 4)}-${period.slice(4)}-01`;
  const warnings: string[] = [];
  const tx: string[] = [];
  let taxable = new Decimal(0);
  let salesVat = new Decimal(0);
  let exempt = new Decimal(0);
  let salesRecords = 0;

  const record = (
    type: string,
    party: string,
    date: string,
    ref: string,
    vat: Decimal,
    negative: boolean,
    net: Decimal,
    allocation: string | null,
  ) => {
    const r = `${type}${digits(party, 9)}${date.replace(/-/g, '')}0000${digits(ref, 9)}${n(vat, 9, 'VAT')}${negative ? '-' : '+'}${n(net, 10, 'amount')}${digits(allocation, 9)}`;
    if (r.length !== 60) throw new Pcn874Error(`transaction record is ${r.length} long`);
    tx.push(r);
  };

  // ---- Sales: tax invoices and credit notes issued in the period ----
  const sales = await c.query<{
    doc_type: string;
    doc_no: string;
    issue_date: string;
    subtotal: string;
    total_func: string;
    rate: string;
    vat_id: string | null;
    allocation_number: string | null;
    all_zero: boolean;
  }>(
    `select i.doc_type, i.doc_no::text, to_char(i.issue_date, 'YYYY-MM-DD') as issue_date, i.subtotal, i.total_func, i.rate, c.vat_id, i.allocation_number,
            exists (select 1 from ar.invoice_line l where l.invoice_id = i.id)
              and not exists (select 1 from ar.invoice_line l where l.invoice_id = i.id and l.tax_code <> 'ZERO') as all_zero
       from ar.invoice i join ar.customer c on c.id = i.customer_id
      where i.company_id = $1 and i.doc_type in ('tax_invoice', 'credit_note')
        and i.issue_date >= $2::date and i.issue_date < ($2::date + interval '1 month')
        -- An invoice cancelled after an ITA refusal, and its cancellation, are left out (§8 option 1).
        and not exists (select 1 from regil.allocation a
                         where a.decision = 'cancel' and a.invoice_id in (i.id, i.credit_of_id))
      order by i.issue_date, i.doc_no`,
    [companyId, from],
  );
  const agg = { count: 0, vat: new Decimal(0), net: new Decimal(0), last: from };
  for (const i of sales.rows) {
    const net = shekel(new Decimal(i.subtotal).times(i.rate));
    const vat = shekel(new Decimal(i.total_func)).minus(net);
    const credit = i.doc_type === 'credit_note';
    const sign = credit ? -1 : 1;
    if (vat.gt(0)) {
      taxable = taxable.plus(net.times(sign));
      salesVat = salesVat.plus(vat.times(sign));
    } else exempt = exempt.plus(net.times(sign));
    if (i.all_zero && vat.isZero() && !(i.vat_id && /^\d{1,9}$/.test(i.vat_id))) {
      // Export: zero-rated sale to a foreign customer. 999999999 = no export declaration number held.
      record('Y', '999999999', i.issue_date, i.doc_no, new Decimal(0), credit, net, null);
      salesRecords++;
    } else if (i.vat_id && /^\d{1,9}$/.test(i.vat_id)) {
      record('S', i.vat_id, i.issue_date, i.doc_no, vat, credit, net, i.allocation_number);
      salesRecords++;
    } else {
      // Unidentified customers: one aggregate L record (count of documents in the reference field).
      if (net.gt(5000))
        warnings.push(`invoice ${i.doc_no} is above ₪5,000 and the customer has no VAT number`);
      agg.count++;
      agg.vat = agg.vat.plus(vat.times(sign));
      agg.net = agg.net.plus(net.times(sign));
      agg.last = i.issue_date > agg.last ? i.issue_date : agg.last;
    }
  }
  if (agg.count) {
    record(
      'L',
      '',
      agg.last,
      String(agg.count),
      agg.vat.abs(),
      agg.net.isNeg(),
      agg.net.abs(),
      null,
    );
    salesRecords++;
  }

  // ---- Inputs: vendor bills in the period whose VAT is deductible ----
  const bills = await c.query<{
    id: string;
    doc_no: string;
    vendor_invoice_no: string;
    bill_date: string;
    rate: string;
    vat_amount: string;
    subtotal: string;
    vat_id: string | null;
    allocation_number: string | null;
  }>(
    `select b.id, b.doc_no::text, b.vendor_invoice_no, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date, b.rate, b.vat_amount, b.subtotal, v.vat_id, b.allocation_number
       from ap.bill b join ap.vendor v on v.id = b.vendor_id
      where b.company_id = $1 and not b.is_opening and b.vat_deductible and b.vat_amount > 0
        and b.bill_date >= $2::date and b.bill_date < ($2::date + interval '1 month')
      order by b.bill_date, b.doc_no`,
    [companyId, from],
  );
  let otherVat = new Decimal(0);
  let equipmentVat = new Decimal(0);
  let inputRecords = 0;
  for (const b of bills.rows) {
    if (!b.vat_id || !/^\d{1,9}$/.test(b.vat_id)) {
      warnings.push(
        `bill ${b.doc_no} (${b.vendor_invoice_no}): the vendor has no VAT number, so its VAT cannot be reported`,
      );
      continue;
    }
    const vat = shekel(new Decimal(b.vat_amount).times(b.rate));
    const net = shekel(new Decimal(b.subtotal).times(b.rate));
    // Equipment (fixed-asset) input VAT is split out in the header by the line's account type.
    const eq = await c.query<{ s: string | null }>(
      `select sum(l.line_vat) as s from ap.bill_line l join ledger.account a on a.id = l.expense_account_id
        where l.bill_id = $1 and a.type = 'asset'`,
      [b.id],
    );
    const eqVat = shekel(new Decimal(eq.rows[0]?.s ?? 0).times(b.rate));
    equipmentVat = equipmentVat.plus(eqVat);
    otherVat = otherVat.plus(vat.minus(eqVat));
    record('T', b.vat_id, b.bill_date, b.vendor_invoice_no, vat, false, net, b.allocation_number);
    inputRecords++;
  }

  if (taxable.isNeg() || salesVat.isNeg())
    throw new Pcn874Error(
      'sales for the period are negative; the header accepts only "+", so this period needs a technical self-invoice pair (M and C, pcn874.md §6.4), which ERP4 does not issue yet',
    );
  const toPay = salesVat.minus(otherVat).minus(equipmentVat);
  const created8 = created.toISOString().slice(0, 10).replace(/-/g, '');
  const header =
    `O${digits(s.vat_number, 9)}${period}1${created8}` +
    `+${n(taxable, 11, 'taxable sales')}+${n(salesVat, 9, 'sales VAT')}` +
    `+${'0'.repeat(11)}+${'0'.repeat(9)}${n(salesRecords, 9, 'sales records')}` +
    `+${n(exempt, 11, 'exempt sales')}+${n(otherVat, 9, 'input VAT')}+${n(equipmentVat, 9, 'equipment VAT')}` +
    `${n(inputRecords, 9, 'input records')}${toPay.isNeg() ? '-' : '+'}${n(toPay, 11, 'to pay')}`;
  if (header.length !== 131) throw new Pcn874Error(`header is ${header.length} long`);
  const closing = `X${digits(s.vat_number, 9)}`;
  return {
    text: [header, ...tx, closing].map((l) => `${l}\r\n`).join(''),
    header: {
      period,
      taxableSales: taxable.toFixed(0),
      salesVat: salesVat.toFixed(0),
      exemptSales: exempt.toFixed(0),
      otherInputVat: otherVat.toFixed(0),
      equipmentInputVat: equipmentVat.toFixed(0),
      toPay: toPay.toFixed(0),
      salesRecords,
      inputRecords,
    },
    warnings,
  };
}
