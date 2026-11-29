import { describe, expect, it } from 'vitest';
import { approvalRequest, eligibility, readApproval, validIsraeliId } from './approval.ts';

const base = {
  docType: 'tax_invoice',
  subtotalFunc: '6000',
  vatFunc: '1080',
  customerIsDealer: true,
  customerVatId: '123456782',
};

describe('allocation eligibility (IL-R2)', () => {
  it('requires a number above the threshold, with VAT, for a dealer customer', () => {
    expect(eligibility(base, '5000')).toEqual({ required: true });
  });
  it('the threshold is strict ("above"): equal is not required', () => {
    expect(eligibility({ ...base, subtotalFunc: '5000' }, '5000')).toMatchObject({
      required: false,
      reason: 'below_threshold',
    });
  });
  it('credit notes, zero VAT and non-dealers never require one', () => {
    expect(eligibility({ ...base, docType: 'credit_note' }, '5000')).toMatchObject({
      reason: 'credit_note',
    });
    expect(eligibility({ ...base, vatFunc: '0' }, '5000')).toMatchObject({ reason: 'no_vat' });
    expect(eligibility({ ...base, customerIsDealer: false }, '5000')).toMatchObject({
      reason: 'not_a_dealer',
    });
    expect(eligibility({ ...base, customerVatId: null }, '5000')).toMatchObject({
      reason: 'not_a_dealer',
    });
  });
});

describe('Approval request and response (ita-invoices-api.md §3)', () => {
  const req = approvalRequest({
    invoiceId: 'a7f0c2d4-1111-4222-8333-444455556666',
    docType: 'tax_invoice',
    vatNumber: '514000000',
    softwareNumber: '514000000',
    userName: 'ERP4 user',
    docNo: '1042',
    customerVatId: '123456782',
    customerName: 'לקוח בע"מ עם שם ארוך מאוד שנחתך',
    invoiceDate: '2026-11-28',
    issuanceDate: '2026-11-28',
    subtotal: '6000',
    vat: '1080',
    total: '7080',
    lines: [
      {
        description: 'Drill kit',
        quantity: '10',
        unitPrice: '600',
        total: '6000',
        vatRate: '18',
        vat: '1080',
        sku: 'KIT-DRILL',
      },
    ],
  });
  it('uses the exact published keys and lengths', () => {
    expect(req).toMatchObject({
      invoice_type: 305,
      vat_number: 514000000,
      customer_vat_number: 123456782,
      invoice_reference_number: '1042',
      amount_before_discount: 6000,
      Discount: 0,
      payment_amount: 6000,
      vat_amount: 1080,
      payment_amount_including_vat: 7080,
    });
    expect(String(req['customer_name']).length).toBeLessThanOrEqual(25);
    expect((req['items'] as { Index: number; catalog_id: string }[])[0]).toMatchObject({
      Index: 1,
      catalog_id: 'KIT-DRILL',
    });
    expect(req).not.toHaveProperty('Action');
  });
  it('reverse charge requires zero VAT', () => {
    expect(() => approvalRequest({ docType: 'tax_invoice', vat: '1', action: 3 } as never)).toThrow(
      /VAT 0/,
    );
  });
  it('reads approvals, refusals (HTTP 200) and data errors', () => {
    expect(
      readApproval(200, { approved: true, confirmation_number: '20240627231846297178091822' }),
    ).toEqual({
      kind: 'approved',
      confirmationNumber: '20240627231846297178091822',
      printed: '178091822',
    });
    expect(
      readApproval(200, {
        approved: false,
        confirmation_number: '0',
        message: { errors: [{ code: 460, message: 'Invoice not approved' }] },
      }),
    ).toEqual({ kind: 'refused', code: 460 });
    expect(
      readApproval(200, {
        approved: false,
        message: { errors: [{ code: 462, message: 'decided' }] },
      }),
    ).toEqual({ kind: 'already_decided' });
    expect(
      readApproval(400, { message: { errors: [{ code: 434, message: 'too old' }] } }),
    ).toMatchObject({ kind: 'invalid' });
    expect(readApproval(503, {})).toMatchObject({ kind: 'retry', status: 503 });
  });
  it('validates Israeli ID check digits', () => {
    expect(validIsraeliId('123456782')).toBe(true);
    expect(validIsraeliId('123456789')).toBe(false);
    expect(validIsraeliId('000000018')).toBe(true);
  });
});
