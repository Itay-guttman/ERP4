import { Decimal } from 'decimal.js';

/**
 * Allocation-number rules and the Approval request (docs/regulation/il: IL-R1, IL-R2, IL-R4;
 * ita-invoices-api.md §3, §8, §9). Pure functions: no I/O.
 */

/** ERP4 document types to ITA codes (Table 2.5). Credit notes never need a number. */
export const DOC_CODE: Record<string, number> = {
  tax_invoice: 305,
  invoice_receipt: 320,
  credit_note: 330,
};
const NEEDS_NUMBER = new Set([305, 310, 320, 332, 345, 348]);

export interface InvoiceFacts {
  docType: string;
  /** Amount before VAT, functional currency (NIS). */
  subtotalFunc: Decimal.Value;
  vatFunc: Decimal.Value;
  customerIsDealer: boolean;
  customerVatId: string | null;
}

export type Eligibility =
  | { required: true }
  | {
      required: false;
      reason: 'credit_note' | 'no_vat' | 'below_threshold' | 'not_a_dealer' | 'doc_type';
    };

/**
 * IL-R2: a number is required when the invoice is above the threshold before VAT, has VAT, and the
 * customer is a licensed dealer (who asked for it; ERP4 assumes a dealer customer asks). Any
 * invoice may still get a number on request.
 */
export function eligibility(
  f: InvoiceFacts,
  thresholdBeforeVat: Decimal.Value | null,
): Eligibility {
  const code = DOC_CODE[f.docType];
  if (code === 330) return { required: false, reason: 'credit_note' };
  if (code === undefined || !NEEDS_NUMBER.has(code)) return { required: false, reason: 'doc_type' };
  if (new Decimal(f.vatFunc).lte(0)) return { required: false, reason: 'no_vat' };
  if (!f.customerIsDealer || !f.customerVatId) return { required: false, reason: 'not_a_dealer' };
  if (thresholdBeforeVat === null || new Decimal(f.subtotalFunc).lte(thresholdBeforeVat))
    return { required: false, reason: 'below_threshold' };
  return { required: true };
}

/** Israeli ID / dealer number check digit (9 digits, Luhn-like weights 1,2). */
export function validIsraeliId(id: string): boolean {
  if (!/^\d{5,9}$/.test(id)) return false;
  const d = id.padStart(9, '0');
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(d[i]) * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

export interface ApprovalInput {
  /** Stable for the document's life; the ITA reuses it for decisions and re-requests (§11). */
  invoiceId: string;
  docType: string;
  vatNumber: string;
  /** Registration-certificate number; with none, the issuer's company number (§3.1 #15). */
  softwareNumber: string;
  userName: string;
  docNo: string;
  customerVatId: string;
  customerName: string;
  invoiceDate: string;
  issuanceDate: string;
  subtotal: Decimal.Value;
  discount?: Decimal.Value;
  vat: Decimal.Value;
  total: Decimal.Value;
  lines: {
    description: string;
    quantity: Decimal.Value;
    unitPrice: Decimal.Value;
    total: Decimal.Value;
    vatRate: Decimal.Value;
    vat: Decimal.Value;
    sku?: string;
  }[];
  /** 3 = reverse charge after a refusal (VAT must be 0); 4 = from a pro forma. */
  action?: 3 | 4;
}

const money = (v: Decimal.Value) => Number(new Decimal(v).toFixed(2));
const cut = (s: string, n: number) => s.slice(0, n);

/** The Approval body with the exact keys of S2 Table 2.1 and 2.2 (casing as published). */
export function approvalRequest(x: ApprovalInput): Record<string, unknown> {
  const code = DOC_CODE[x.docType];
  if (!code) throw new Error(`no ITA document code for ${x.docType}`);
  if (x.action === 3 && !new Decimal(x.vat).isZero())
    throw new Error('reverse charge requires VAT 0');
  const discount = new Decimal(x.discount ?? 0).abs();
  return {
    invoice_id: cut(x.invoiceId, 50),
    invoice_type: code,
    vat_number: Number(x.vatNumber),
    user_name: cut(x.userName, 25),
    invoice_reference_number: cut(x.docNo, 20),
    customer_vat_number: Number(x.customerVatId),
    customer_name: cut(x.customerName, 25),
    invoice_date: x.invoiceDate,
    invoice_issuance_date: x.issuanceDate,
    accounting_software_number: Number(x.softwareNumber),
    amount_before_discount: money(new Decimal(x.subtotal).plus(discount)),
    Discount: money(discount),
    payment_amount: money(x.subtotal),
    vat_amount: money(x.vat),
    payment_amount_including_vat: money(x.total),
    ...(x.action ? { Action: x.action } : {}),
    // The array key is not given in S2; customer-side responses use `items` [VERIFY in sandbox].
    items: x.lines.slice(0, 400).map((l, i) => ({
      Index: i + 1,
      ...(l.sku ? { catalog_id: cut(l.sku, 13) } : {}),
      Description: cut(l.description, 30),
      Quantity: money(l.quantity),
      price_per_unit: money(l.unitPrice),
      Discount: 0,
      total_amount: money(l.total),
      vat_rate: Number(new Decimal(l.vatRate).toFixed(2)),
      vat_amount: money(l.vat),
    })),
  };
}

export type ApprovalOutcome =
  | { kind: 'approved'; confirmationNumber: string; printed: string }
  | { kind: 'refused'; code: 460 | 461 }
  | { kind: 'already_decided' }
  | { kind: 'invalid'; errors: { code: number; message: string; param?: string }[] }
  | { kind: 'retry'; status: number; message: string };

interface ItaBody {
  approved?: boolean;
  confirmation_number?: string;
  message?: string | { errors?: { code: number; message: string; param?: string }[] };
}

/** Reads an Approval response (§3.3, §10). Business refusals come back as HTTP 200. */
export function readApproval(status: number, body: unknown): ApprovalOutcome {
  const b = (body ?? {}) as ItaBody;
  const errors = typeof b.message === 'object' && b.message?.errors ? b.message.errors : [];
  const codes = new Set(errors.map((e) => Number(e.code)));
  if (
    status === 200 &&
    b.approved === true &&
    b.confirmation_number &&
    b.confirmation_number !== '0'
  ) {
    const n = String(b.confirmation_number);
    // Print and report the 9 rightmost digits (§3.3).
    return { kind: 'approved', confirmationNumber: n, printed: n.slice(-9) };
  }
  if (status === 200 && codes.has(462)) return { kind: 'already_decided' };
  if (status === 200 && (codes.has(460) || codes.has(461)))
    return { kind: 'refused', code: codes.has(461) ? 461 : 460 };
  if (status === 400 || status === 422) return { kind: 'invalid', errors };
  return {
    kind: 'retry',
    status,
    message: typeof b.message === 'string' ? b.message : JSON.stringify(errors),
  };
}
