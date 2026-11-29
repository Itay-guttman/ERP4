/** How the regulation pack talks to the ITA. Tests and demos swap in the simulator. */
export interface ItaRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
}
export interface ItaResponse {
  status: number;
  body: unknown;
}
export type ItaTransport = (r: ItaRequest) => Promise<ItaResponse>;

/** Real HTTP. A timeout or network failure is a retryable status 0, never a guess. */
export const httpTransport: ItaTransport = async (r) => {
  try {
    const res = await fetch(r.url, {
      method: r.method,
      headers: {
        ...r.headers,
        ...(r.json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(r.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        accept: 'application/json',
      },
      ...(r.json !== undefined
        ? { body: JSON.stringify(r.json) }
        : r.form
          ? { body: new URLSearchParams(r.form).toString() }
          : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep the text
    }
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, body: { message: (err as Error).message } };
  }
};

let current: ItaTransport = httpTransport;
export const transport = (): ItaTransport => current;
/** For tests and the local demo only. */
export const setTransport = (t: ItaTransport): void => {
  current = t;
};

/**
 * A local ITA stand-in that follows the published behavior (ita-invoices-api.md §3, §7, §8,
 * §10): approves, refuses with 460, answers a resent refused id with 461 (no decision) or 462
 * (decided), returns 432 for a bad customer number, answers invoice details by allocation number, and issues OAuth tokens. Document numbers
 * added to `refuse` are refused. Resending an approved id returns the same number (the real
 * behavior is [VERIFY] in the sandbox).
 */
export function createItaSimulator(): ItaTransport & { calls: ItaRequest[]; refuse: Set<string> } {
  const approved = new Map<string, string>();
  const byNumber = new Map<string, Record<string, unknown>>();
  const refused = new Map<string, boolean>(); // invoice_id -> decision sent
  let seq = 0;
  const calls: ItaRequest[] = [];
  const refuse = new Set<string>();
  const err = (status: number, code: number, message: string) => ({
    status,
    body: {
      status,
      message: { errors: [{ code, message }] },
      approved: false,
      confirmation_number: '0',
    },
  });
  const sim = (async (r: ItaRequest): Promise<ItaResponse> => {
    calls.push(r);
    if (r.url.endsWith('/oauth2/token')) {
      return {
        status: 200,
        body: {
          access_token: `at-${++seq}`,
          refresh_token: `rt-${seq}`,
          expires_in: 601,
          refresh_token_expires_in: 7776000,
        },
      };
    }
    if (!r.headers['authorization']?.startsWith('Bearer '))
      return { status: 401, body: { message: 'unauthorized' } };
    const b = (r.json ?? {}) as Record<string, unknown>;
    const id = String(b['invoice_id'] ?? '');
    if (r.url.includes('/Invoice-decision/')) {
      if (!refused.has(id)) return err(400, 463, 'No matching unapproved invoice found');
      refused.set(id, true);
      return { status: 200, body: { status: 200, message: 'Decision accepted' } };
    }
    if (r.url.endsWith('/Invoices/v2/Approval')) {
      if (!b['user_id'] && !b['user_name'])
        return err(400, 446, 'Requeried one of the two fields: user ID or user name');
      const cust = String(b['customer_vat_number'] ?? '');
      if (!/^\d{9}$/.test(cust.padStart(9, '0')) || cust === String(b['vat_number']))
        return err(400, 432, 'Customer VAT Number is incorrect');
      if (refused.has(id) && b['Action'] !== 3)
        return err(200, refused.get(id) ? 462 : 461, 'The unapproved invoice exists');
      const known = approved.get(id);
      if (known)
        return {
          status: 200,
          body: {
            status: 200,
            message: 'Invoice approved',
            approved: true,
            confirmation_number: known,
          },
        };
      if (refuse.has(String(b['invoice_reference_number'])) && b['Action'] !== 3) {
        refused.set(id, false);
        return err(200, 460, 'Invoice not approved');
      }
      const n = `2026${String(Date.now()).slice(-10)}${String(++seq).padStart(12, '0')}`;
      approved.set(id, n);
      byNumber.set(n, b);
      return {
        status: 200,
        body: { status: 200, message: 'Invoice approved', approved: true, confirmation_number: n },
      };
    }
    if (r.url.includes('/MinimumAmount')) return { status: 200, body: { minimum_amount: 900 } };
    if (r.url.endsWith('/invoice-information/v1/details')) {
      const want = String(b['Confirmation_Number'] ?? '');
      const hit = [...byNumber.entries()].find(([k]) => k === want || k.endsWith(want));
      if (!hit)
        return { status: 200, body: { Status: 200, Message: 'Cannot retrieve information' } };
      const inv = hit[1];
      return {
        status: 200,
        body: {
          Status: 200,
          Message: {
            Vat_Number: inv['vat_number'],
            Customer_VAT_Number: inv['customer_vat_number'],
            Invoice_Reference_Number: inv['invoice_reference_number'],
            Invoice_Date: inv['invoice_date'],
            Payment_Amount: inv['payment_amount'],
            VAT_Amount: inv['vat_amount'],
            Payment_Amount_Including_VAT: inv['payment_amount_including_vat'],
          },
        },
      };
    }
    return { status: 404, body: { message: 'not found' } };
  }) as ItaTransport & { calls: ItaRequest[]; refuse: Set<string> };
  sim.calls = calls;
  sim.refuse = refuse;
  return sim;
}
