/**
 * The Spend apps' part of the demo company: purchase requests at every stage (ordered, waiting for
 * approval, a draft with two quotes), vendor invoices with their PDF in the archive (to review,
 * waiting, approved, paid), and expenses (a reimbursed report, one waiting, receipts not yet on a
 * report). Israeli names and shekels in Hebrew, American names and dollars in English.
 */

type Lang = 'he' | 'en';

interface SpendSet {
  vatRate: string;
  ruleRequest: string;
  ruleInvoice: string;
  budget: [string, string];
  requests: { title: string; lines: [string, string, string][] }[];
  rfq: string;
  quotes: [number, string, string][];
  /** vendor index, invoice no., days ago, lines [description, qty, unit price], where it ends */
  invoices: [
    number,
    string,
    number,
    [string, string, string][],
    'review' | 'submit' | 'approved' | 'paid',
  ][];
  reports: [string, string][];
  /** merchant, days ago, amount, tax, category account code */
  expenses: [string, number, string, string | null, string][];
  trip: [string, string];
  comment: string;
}

const SETS: Record<Lang, SpendSet> = {
  he: {
    vatRate: '0.18',
    ruleRequest: '5000',
    ruleInvoice: '10000',
    budget: ['תקציב ציוד משרדי', 'Office equipment budget'],
    requests: [
      { title: 'כיסאות לחדר הישיבות', lines: [['כיסא משרדי ארגונומי', '6', '480']] },
      {
        title: 'מחשבים ניידים לעובדים החדשים',
        lines: [
          ['מחשב נייד 14 אינץ׳', '3', '5200'],
          ['תיק למחשב', '3', '150'],
        ],
      },
      { title: 'מכונת קפה למטבח', lines: [['מכונת קפה אוטומטית', '1', '3400']] },
    ],
    rfq: 'מכונת קפה למטבח: הצעות מחיר',
    quotes: [
      [0, '3400', '7'],
      [2, '3150', '14'],
    ],
    invoices: [
      [
        2,
        '45021',
        2,
        [
          ['נייר צילום A4 (קרטון)', '10', '120'],
          ['טונר למדפסת', '2', '380'],
        ],
        'review',
      ],
      [0, '7781', 6, [['קרטונים לאריזה', '400', '28.5']], 'submit'],
      [1, '20419', 12, [['מדפי נירוסטה', '4', '650']], 'approved'],
      [2, '44871', 25, [['ריהוט משרדי', '1', '2800']], 'paid'],
    ],
    reports: [
      ['נסיעה לכנס בתל אביב', 'כנס לקוחות'],
      ['הוצאות נובמבר', 'פגישות עם לקוחות'],
    ],
    expenses: [
      ['גט טקסי', 22, '86', null, '6240'],
      ['מלון דן תל אביב', 21, '1180', '180', '6200'],
      ['קפה לנדוור', 21, '236', '36', '6210'],
      ['אופיס דיפו', 9, '354', '54', '6220'],
      ['מסעדת הדסון', 4, '590', '90', '6210'],
      ['זום (מנוי חודשי)', 2, '59', '9', '6230'],
    ],
    trip: ['תל אביב - חיפה ובחזרה', '190'],
    comment: 'המחיר של הטונר גבוה מהרגיל, לבדוק מול ההצעה',
  },
  en: {
    vatRate: '0',
    ruleRequest: '1500',
    ruleInvoice: '900',
    budget: ['תקציב ציוד משרדי', 'Office equipment budget'],
    requests: [
      { title: 'Chairs for the conference room', lines: [['Ergonomic office chair', '6', '130']] },
      {
        title: 'Laptops for new hires',
        lines: [
          ['14-inch laptop', '3', '1400'],
          ['Laptop sleeve', '3', '40'],
        ],
      },
      {
        title: 'Coffee machine for the kitchen',
        lines: [['Automatic coffee machine', '1', '950']],
      },
    ],
    rfq: 'Coffee machine for the kitchen: quotes',
    quotes: [
      [0, '950', '7'],
      [2, '890', '14'],
    ],
    invoices: [
      [
        2,
        'INV-45021',
        2,
        [
          ['Copy paper A4 (case)', '10', '42'],
          ['Printer toner', '2', '115'],
        ],
        'review',
      ],
      [0, 'PP-7781', 6, [['Shipping boxes', '400', '2.4']], 'submit'],
      [1, 'MSW-20419', 12, [['Stainless steel shelving', '4', '180']], 'approved'],
      [2, 'INV-44871', 25, [['Office furniture', '1', '780']], 'paid'],
    ],
    reports: [
      ['Customer conference in Chicago', 'Customer conference'],
      ['November expenses', 'Customer meetings'],
    ],
    expenses: [
      ['Uber', 22, '38.50', null, '6240'],
      ['Hilton Chicago', 21, '412', null, '6200'],
      ['Blue Bottle Coffee', 21, '24.80', null, '6210'],
      ['Staples', 9, '89.99', null, '6220'],
      ["Joe's Steakhouse", 4, '186', null, '6210'],
      ['Zoom (monthly)', 2, '15.99', null, '6230'],
    ],
    trip: ['Chicago - Milwaukee and back', '180'],
    comment: 'Toner price is higher than usual, check it against the quote',
  },
};

/** A one-page PDF with plain text lines (Latin letters), for the demo archive. */
export function textPdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[^\x20-\x7e]/g, '?').replace(/([\\()])/g, '\\$1');
  const body = lines
    .map(
      (l, i) =>
        `BT /F1 ${i === 0 ? 18 : 11} Tf 56 ${780 - i * (i === 0 ? 0 : 18) - (i ? 30 : 0)} Td (${esc(l)}) Tj ET`,
    )
    .join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export interface SpendDemoInput {
  lang: Lang;
  currency: string;
  ago: (days: number) => string;
  /** A catalog command as the demo loader (fixed idempotency keys). */
  run: (
    name: string,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown> & { id: string }>;
  /** An internal bus command (what the AI read, as if a file had been scanned). */
  internal: (
    name: string,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown> & { id: string }>;
  vendors: { id: string; nameEn: string }[];
  stock: { id: string }[];
  people: { id: string }[];
}

export async function loadSpendDemo(x: SpendDemoInput): Promise<Record<string, number>> {
  const s = SETS[x.lang];
  const { run, ago } = x;
  const money = (n: number) => n.toFixed(2);
  const setup = (await run('spend.setup', { lang: x.lang })) as unknown as {
    byCode: Record<string, string>;
  };
  await run('spend.setSettings', { mileageRate: x.lang === 'he' ? '2.5' : '0.7' });
  await x.internal('spend.demoRule', {
    doc_kind: 'request',
    min_amount: s.ruleRequest,
    step: '1',
  });
  await x.internal('spend.demoRule', {
    doc_kind: 'invoice',
    min_amount: s.ruleInvoice,
    step: '1',
  });
  await x.internal('spend.demoRule', {
    doc_kind: 'expense',
    min_amount: '0',
    step: '1',
    approver_id: x.people[0]?.id,
  });
  const year = ago(0).slice(0, 4);
  const budget = await run('proc.budget.create', {
    name: x.lang === 'he' ? s.budget[0] : s.budget[1],
    period_start: `${year}-01-01`,
    period_end: `${year}-12-31`,
    amount: x.lang === 'he' ? '60000' : '16000',
  });

  // Purchase requests: ordered, waiting for approval, a draft with two quotes.
  const reqs = [];
  for (const [i, r] of s.requests.entries()) {
    const req = await run('proc.request.create', {
      title: r.title,
      requester_id: x.people[i + 1]?.id,
      budget_id: budget.id,
      needed_by: ago(-14 - i * 7),
      ...(i === 0 ? { vendor_id: x.vendors[2]?.id } : {}),
    });
    for (const [description, qty, price] of r.lines)
      await run('proc.request_line.create', {
        request_id: req.id,
        description,
        qty,
        unit_price: price,
        ...(i === 0 ? { item_id: x.stock[4]?.id } : {}),
      });
    reqs.push(req);
  }
  const first = await run('spend.submit', { kind: 'request', id: reqs[0]?.id });
  if (first['status'] === 'pending')
    await run('spend.approve', { kind: 'request', id: reqs[0]?.id });
  await run('proc.createPO', { id: reqs[0]?.id, poDate: ago(10) });
  await run('spend.submit', { kind: 'request', id: reqs[1]?.id });
  const rfq = await run('proc.rfq.create', {
    title: s.rfq,
    request_id: reqs[2]?.id,
    due_date: ago(-5),
  });
  for (const [v, total, days] of s.quotes)
    await run('proc.quote.create', {
      rfq_id: rfq.id,
      vendor_id: x.vendors[v]?.id,
      total,
      lead_days: days,
      valid_until: ago(-30),
    });

  // Vendor invoices, each with its PDF in the archive, read as the AI would.
  let invoices = 0;
  for (const [v, no, days, lines, end] of s.invoices) {
    const vendor = x.vendors[v];
    if (!vendor) continue;
    const subtotal = lines.reduce((t, [, q, p]) => t + Number(q) * Number(p), 0);
    const tax = subtotal * Number(s.vatRate);
    const pdf = textPdf([
      'INVOICE',
      vendor.nameEn,
      `Invoice no. ${no}`,
      `Date: ${ago(days)}`,
      '',
      ...lines.map(
        ([d, q, p]) => `${q} x ${d.replace(/[^\x20-\x7e]/g, '').trim() || 'Item'}  @ ${p}`,
      ),
      '',
      `Subtotal: ${money(subtotal)} ${x.currency}`,
      `Tax: ${money(tax)}`,
      `Total: ${money(subtotal + tax)} ${x.currency}`,
    ]);
    const file = await run('spend.upload', {
      name: `${no}.pdf`,
      mime: 'application/pdf',
      data: pdf.toString('base64'),
      kind: 'invoice',
    });
    const inv = await x.internal('apinv.captureRead', {
      fileId: file.id,
      source: 'upload',
      aiError: null,
      read: {
        vendorName: vendor.nameEn,
        vendorTaxId: null,
        invoiceNo: no,
        invoiceDate: ago(days),
        dueDate: ago(days - 30),
        currency: x.currency,
        subtotal: money(subtotal),
        tax: money(tax),
        total: money(subtotal + tax),
        allocationNumber: null,
        poNumber: null,
        lines: lines.map(([description, qty, unitPrice]) => ({
          description,
          qty,
          unitPrice,
          amount: money(Number(qty) * Number(unitPrice)),
        })),
        confidence: 0.97,
        issues: [],
      },
    });
    invoices++;
    if (invoices === 1) await run('spend.comment.create', { invoice_id: inv.id, body: s.comment });
    if (end === 'review') continue;
    await run('spend.submit', { kind: 'invoice', id: inv.id });
    if (end === 'submit' || end === 'approved') continue;
    await run('apinv.post', { id: inv.id, postDate: ago(days) });
    await run('apinv.pay', { id: inv.id, paymentDate: ago(days - 10) });
  }

  // Expenses: a reimbursed trip, a report waiting for approval, and receipts not yet reported.
  const who = x.people[1]?.id;
  const reports = [];
  for (const [title, purpose] of s.reports)
    reports.push(await run('exp.report.create', { title, purpose, employee_id: who }));
  for (const [i, [merchant, days, amount, tax, code]] of s.expenses.entries()) {
    const receipt =
      i % 2 === 1
        ? await run('spend.upload', {
            name: `receipt-${i + 1}.pdf`,
            mime: 'application/pdf',
            data: textPdf([
              'RECEIPT',
              merchant.replace(/[^\x20-\x7e]/g, '').trim() || 'Receipt',
              `Date: ${ago(days)}`,
              `Total: ${amount} ${x.currency}`,
            ]).toString('base64'),
            kind: 'receipt',
          })
        : null;
    await run('exp.expense.create', {
      employee_id: who,
      merchant,
      spent_on: ago(days),
      amount,
      ...(tax ? { tax } : {}),
      currency: x.currency,
      category_id: setup.byCode[code],
      ...(receipt ? { file_id: receipt.id } : {}),
      ...(i < 3 ? { report_id: reports[0]?.id } : i < 5 ? { report_id: reports[1]?.id } : {}),
    });
  }
  await run('exp.mileage', {
    employeeId: who,
    reportId: reports[0]?.id,
    date: ago(22),
    km: s.trip[1],
    route: s.trip[0],
  });
  await run('spend.submit', { kind: 'expense', id: reports[0]?.id });
  await run('spend.approve', { kind: 'expense', id: reports[0]?.id });
  await run('exp.post', { id: reports[0]?.id, postDate: ago(18) });
  await run('exp.reimburse', { id: reports[0]?.id, paymentDate: ago(15) });
  await run('spend.submit', { kind: 'expense', id: reports[1]?.id });

  return { purchaseRequests: reqs.length, invoices, expenseReports: reports.length };
}
