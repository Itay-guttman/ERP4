import { Decimal } from 'decimal.js';
import type { Pool } from 'pg';
import { withSession } from '@erp4/kernel';
import { AllocationError, type Who } from './allocation.ts';
import { endpoints } from './ita/endpoints.ts';
import { transport } from './ita/transport.ts';
import { accessToken, settingsOf } from './oauth.ts';

/**
 * Checks a vendor bill's allocation number with the ITA (customer side, ita-invoices-api.md §5):
 * the ITA's invoice must name this vendor and this company, and its amounts must match the bill
 * (within ₪1 for rounding). Input VAT on bills above the threshold depends on a valid number.
 */
export async function checkBillAllocation(
  pool: Pool,
  who: Who,
  companyId: string,
  billId: string,
): Promise<{ status: 'verified' | 'mismatch' | 'not_found' | 'error'; differences?: string[] }> {
  const session = { principalId: who.userId, companyIds: who.companyIds };
  const prep = await withSession(pool, session, async (c) => {
    const s = await settingsOf(c, companyId);
    if (!s) throw new AllocationError('set up the Israeli regulation pack first');
    const b = await c.query<{
      allocation_number: string | null;
      subtotal: string;
      vat_amount: string;
      rate: string;
      vat_id: string | null;
      bill_date: string;
    }>(
      `select b.allocation_number, b.subtotal, b.vat_amount, b.rate, v.vat_id, to_char(b.bill_date, 'YYYY-MM-DD') as bill_date
         from ap.bill b join ap.vendor v on v.id = b.vendor_id where b.id = $1 and b.company_id = $2`,
      [billId, companyId],
    );
    const bill = b.rows[0];
    if (!bill) throw new AllocationError('bill not found');
    if (!bill.allocation_number) throw new AllocationError('the bill has no allocation number');
    return {
      s,
      bill,
      url: endpoints(s.environment).details,
      token: await accessToken(c, companyId),
    };
  });
  const { s, bill } = prep;
  const res = await transport()({
    url: prep.url,
    method: 'POST',
    headers: { authorization: `Bearer ${prep.token}` },
    json: {
      Customer_VAT_Number: Number(s.vat_number),
      Confirmation_Number: bill.allocation_number,
      ...(bill.vat_id && /^\d{1,9}$/.test(bill.vat_id) ? { Vat_Number: Number(bill.vat_id) } : {}),
    },
  });
  const body = (res.body ?? {}) as { Message?: unknown };
  let status: 'verified' | 'mismatch' | 'not_found' | 'error';
  const differences: string[] = [];
  if (res.status !== 200) status = 'error';
  else if (typeof body.Message !== 'object' || body.Message === null) status = 'not_found';
  else {
    const m = body.Message as Record<string, unknown>;
    const net = new Decimal(bill.subtotal).times(bill.rate);
    const vat = new Decimal(bill.vat_amount).times(bill.rate);
    if (bill.vat_id && String(m['Vat_Number'] ?? '') !== String(Number(bill.vat_id)))
      differences.push(`vendor ${String(m['Vat_Number'])} ≠ ${bill.vat_id}`);
    if (String(m['Customer_VAT_Number'] ?? '') !== String(Number(s.vat_number)))
      differences.push(`customer ${String(m['Customer_VAT_Number'])} ≠ ${s.vat_number}`);
    if (
      net
        .minus(String(m['Payment_Amount'] ?? 0))
        .abs()
        .gt(1)
    )
      differences.push(`amount ${String(m['Payment_Amount'])} ≠ ${net.toFixed(2)}`);
    if (
      vat
        .minus(String(m['VAT_Amount'] ?? 0))
        .abs()
        .gt(1)
    )
      differences.push(`VAT ${String(m['VAT_Amount'])} ≠ ${vat.toFixed(2)}`);
    status = differences.length ? 'mismatch' : 'verified';
  }
  await withSession(pool, session, (c) =>
    c.query(
      `insert into regil.bill_check (bill_id, company_id, allocation_number, status, differences, response, checked_by)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (bill_id) do update set allocation_number = excluded.allocation_number, status = excluded.status,
         differences = excluded.differences, response = excluded.response, checked_by = excluded.checked_by, checked_at = now()`,
      [
        billId,
        companyId,
        bill.allocation_number,
        status,
        JSON.stringify(differences),
        JSON.stringify(res.body),
        who.userId,
      ],
    ),
  );
  return differences.length ? { status, differences } : { status };
}
