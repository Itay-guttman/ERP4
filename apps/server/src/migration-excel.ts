import { z } from 'zod';
import { inCompany, type Actor, type Deps } from './api-surface.ts';
import { SYNONYMS, suggestMapping } from './migration.ts';

/**
 * Migration from Excel without any API (Itay, 29.11.2026): ERP4 tells the user exactly which
 * reports to export from the old system, the user uploads the workbook(s), and ERP4 recognizes
 * each sheet (customers, vendors, items, open invoices...), maps its columns, checks every row,
 * and loads all sheets in the right order. The migration engine (source keys, dry runs, tie-out)
 * does the work; this file only decides what each sheet is.
 */

interface Target {
  command: string;
  he: string;
  en: string;
  /** Words a sheet name or file name may contain. */
  names: string[];
  /** Load order: master data first, then opening documents, then balances. */
  order: number;
  /** Fixed values when the sheet has no such column (the user sees them before loading). */
  defaults?: Record<string, unknown>;
  /** The column that identifies a row, so re-loading never duplicates. */
  keyField?: string;
}

export const TARGETS: Target[] = [
  {
    command: 'ledger.createAccount',
    he: 'תוכנית חשבונות',
    en: 'Chart of accounts',
    names: ['account', 'accounts', 'חשבונות', 'כרטיסים', 'coa', 'chart'],
    order: 1,
    keyField: 'code',
  },
  {
    command: 'inv.createWarehouse',
    he: 'מחסנים',
    en: 'Warehouses',
    names: ['warehouse', 'warhs', 'מחסן', 'מחסנים', 'location'],
    order: 2,
    keyField: 'code',
  },
  {
    command: 'ar.createCustomer',
    he: 'לקוחות',
    en: 'Customers',
    names: ['customer', 'customers', 'cust', 'לקוח', 'לקוחות'],
    order: 3,
    keyField: 'code',
  },
  {
    command: 'ap.createVendor',
    he: 'ספקים',
    en: 'Vendors',
    names: ['vendor', 'vendors', 'supplier', 'suppliers', 'ספק', 'ספקים'],
    order: 4,
    keyField: 'code',
    defaults: { withholdingStatus: 'subject' },
  },
  {
    command: 'inv.createItem',
    he: 'פריטים',
    en: 'Items',
    names: [
      'item',
      'items',
      'part',
      'parts',
      'logpart',
      'product',
      'products',
      'פריט',
      'פריטים',
      'מוצרים',
    ],
    order: 5,
    keyField: 'sku',
  },
  {
    command: 'ar.openingInvoice',
    he: 'חשבוניות לקוח פתוחות',
    en: 'Open customer invoices',
    names: [
      'open invoices',
      'ar open',
      'receivable',
      'חובות לקוחות',
      'חשבוניות פתוחות',
      'גיול לקוחות',
    ],
    order: 6,
  },
  {
    command: 'ap.openingBill',
    he: 'חשבוניות ספק פתוחות',
    en: 'Open vendor bills',
    names: ['open bills', 'ap open', 'payable', 'חובות לספקים', 'גיול ספקים'],
    order: 7,
  },
  {
    command: 'ar.openingCredit',
    he: 'זכויות פתוחות של לקוחות',
    en: 'Open customer credits',
    names: ['unapplied', 'credits', 'זכויות'],
    order: 8,
  },
  {
    command: 'inv.openingStock',
    he: 'יתרות מלאי',
    en: 'Opening stock',
    names: ['stock', 'inventory', 'on hand', 'מלאי', 'יתרות מלאי'],
    order: 9,
  },
  {
    command: 'ledger.openingBalances',
    he: 'מאזן בוחן פתיחה',
    en: 'Opening trial balance',
    names: ['trial balance', 'tb', 'מאזן בוחן', 'מאזן'],
    order: 10,
  },
  {
    command: 'crm.lead.create',
    he: 'לידים',
    en: 'Leads',
    names: ['lead', 'leads', 'ליד', 'לידים'],
    order: 11,
  },
  {
    command: 'hr.department.create',
    he: 'מחלקות',
    en: 'Departments',
    names: ['department', 'מחלקות'],
    order: 12,
  },
  {
    command: 'hr.employee.create',
    he: 'עובדים',
    en: 'Employees',
    names: ['employee', 'employees', 'עובד', 'עובדים'],
    order: 13,
  },
  {
    command: 'proj.project.create',
    he: 'פרויקטים',
    en: 'Projects',
    names: ['project', 'projects', 'פרויקט', 'פרויקטים'],
    order: 14,
  },
  {
    command: 'fa.asset.create',
    he: 'רכוש קבוע',
    en: 'Fixed assets',
    names: ['asset', 'assets', 'רכוש'],
    order: 15,
  },
];

/** What to export from each old system, in order; required ones first. */
const GUIDES: Record<
  string,
  { he: string; en: string; steps: { target: string; required: boolean; he: string; en: string }[] }
> = {
  priority: {
    he: 'פריוריטי',
    en: 'Priority',
    steps: [
      {
        target: 'ledger.createAccount',
        required: true,
        he: 'מסך "חשבונות" (ACCOUNTS) ← ייצוא לאקסל, עם מספר חשבון, תיאור וסוג',
        en: 'Accounts screen (ACCOUNTS) → export to Excel: number, description, type',
      },
      {
        target: 'ar.createCustomer',
        required: true,
        he: 'מסך "לקוחות" (CUSTOMERS) ← ייצוא לאקסל, עם מספר לקוח, שם, מספר עוסק ומטבע',
        en: 'Customers (CUSTOMERS) → export: number, name, VAT number, currency',
      },
      {
        target: 'ap.createVendor',
        required: true,
        he: 'מסך "ספקים" (SUPPLIERS) ← ייצוא לאקסל, עם מספר ספק, שם, מספר עוסק ומטבע',
        en: 'Vendors (SUPPLIERS) → export: number, name, VAT number, currency',
      },
      {
        target: 'inv.createItem',
        required: true,
        he: 'מסך "פריטים" (LOGPART) ← ייצוא לאקסל, עם מק"ט ותיאור',
        en: 'Items (LOGPART) → export: SKU, description',
      },
      {
        target: 'inv.createWarehouse',
        required: false,
        he: 'מסך "מחסנים" ← ייצוא לאקסל',
        en: 'Warehouses → export',
      },
      {
        target: 'ar.openingInvoice',
        required: true,
        he: 'דוח "יתרות לקוחות לפי חשבוניות" (גיול) ליום המעבר',
        en: 'Customer open items (aging) report at cutover',
      },
      {
        target: 'ap.openingBill',
        required: true,
        he: 'דוח "יתרות ספקים לפי חשבוניות" (גיול) ליום המעבר',
        en: 'Vendor open items (aging) report at cutover',
      },
      {
        target: 'inv.openingStock',
        required: true,
        he: 'דוח "יתרות מלאי ושווי" לפי מחסן ליום המעבר',
        en: 'Stock on hand and value by warehouse at cutover',
      },
      {
        target: 'ledger.openingBalances',
        required: true,
        he: 'מאזן בוחן ליום המעבר',
        en: 'Trial balance at cutover',
      },
    ],
  },
  hashavshevet: {
    he: 'חשבשבת / רווחית',
    en: 'Hashavshevet / Rivhit',
    steps: [
      {
        target: 'ledger.createAccount',
        required: true,
        he: 'רשימת כרטיסי חשבון (כולל מיון) ← אקסל',
        en: 'Account cards list → Excel',
      },
      {
        target: 'ar.createCustomer',
        required: true,
        he: 'כרטיסי לקוחות ← אקסל',
        en: 'Customer cards → Excel',
      },
      {
        target: 'ap.createVendor',
        required: true,
        he: 'כרטיסי ספקים ← אקסל',
        en: 'Vendor cards → Excel',
      },
      { target: 'inv.createItem', required: false, he: 'פריטים ← אקסל', en: 'Items → Excel' },
      {
        target: 'ar.openingInvoice',
        required: true,
        he: 'יתרות פתוחות של לקוחות לפי מסמך ליום המעבר',
        en: 'Customer open documents at cutover',
      },
      {
        target: 'ap.openingBill',
        required: true,
        he: 'יתרות פתוחות של ספקים לפי מסמך ליום המעבר',
        en: 'Vendor open documents at cutover',
      },
      {
        target: 'ledger.openingBalances',
        required: true,
        he: 'מאזן בוחן ליום המעבר',
        en: 'Trial balance at cutover',
      },
    ],
  },
  netsuite: {
    he: 'NetSuite',
    en: 'NetSuite',
    steps: [
      {
        target: 'ledger.createAccount',
        required: true,
        he: 'Lists → Accounting → Accounts ← Export (CSV/Excel)',
        en: 'Lists → Accounting → Accounts → Export',
      },
      {
        target: 'ar.createCustomer',
        required: true,
        he: 'Lists → Relationships → Customers ← Export',
        en: 'Customers → Export',
      },
      {
        target: 'ap.createVendor',
        required: true,
        he: 'Lists → Relationships → Vendors ← Export',
        en: 'Vendors → Export',
      },
      {
        target: 'inv.createItem',
        required: true,
        he: 'Lists → Accounting → Items ← Export',
        en: 'Items → Export',
      },
      {
        target: 'ar.openingInvoice',
        required: true,
        he: 'Reports → A/R Aging Detail ליום המעבר',
        en: 'A/R Aging Detail at cutover',
      },
      {
        target: 'ap.openingBill',
        required: true,
        he: 'Reports → A/P Aging Detail ליום המעבר',
        en: 'A/P Aging Detail at cutover',
      },
      {
        target: 'inv.openingStock',
        required: false,
        he: 'Inventory Valuation Detail ליום המעבר',
        en: 'Inventory Valuation at cutover',
      },
      {
        target: 'ledger.openingBalances',
        required: true,
        he: 'Trial Balance ליום המעבר',
        en: 'Trial Balance at cutover',
      },
    ],
  },
  other: {
    he: 'מערכת אחרת / אקסל',
    en: 'Other system / Excel',
    steps: [
      {
        target: 'ledger.createAccount',
        required: true,
        he: 'תוכנית חשבונות: קוד, שם, סוג',
        en: 'Chart of accounts: code, name, type',
      },
      {
        target: 'ar.createCustomer',
        required: true,
        he: 'לקוחות: קוד, שם, מספר עוסק, מטבע',
        en: 'Customers: code, name, VAT number, currency',
      },
      {
        target: 'ap.createVendor',
        required: true,
        he: 'ספקים: קוד, שם, מספר עוסק, מטבע',
        en: 'Vendors: code, name, VAT number, currency',
      },
      {
        target: 'inv.createItem',
        required: false,
        he: 'פריטים: מק"ט, תיאור',
        en: 'Items: SKU, description',
      },
      {
        target: 'ar.openingInvoice',
        required: true,
        he: 'חשבוניות לקוח פתוחות: לקוח, מספר, תאריך, יתרה',
        en: 'Open customer invoices: customer, number, date, balance',
      },
      {
        target: 'ap.openingBill',
        required: true,
        he: 'חשבוניות ספק פתוחות: ספק, מספר, תאריך, יתרה',
        en: 'Open vendor bills: vendor, number, date, balance',
      },
      {
        target: 'ledger.openingBalances',
        required: true,
        he: 'מאזן בוחן ליום המעבר',
        en: 'Trial balance at cutover',
      },
    ],
  },
};

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** How well a sheet matches a target: required fields found, other fields found, and its name. */
export function scoreSheet(
  sheetName: string,
  headers: string[],
  fields: string[],
  required: string[],
  names: string[],
): { score: number; mapping: Record<string, string>; missing: string[] } {
  const mapping = suggestMapping(headers, fields);
  const missing = required.filter((f) => !mapping[f]);
  const reqHit = required.length ? (required.length - missing.length) / required.length : 0.5;
  const allHit = fields.length
    ? Object.keys(mapping).length / Math.min(fields.length, Math.max(headers.length, 1))
    : 0;
  // Sheet names match by whole words (Hebrew may add one prefix letter: ה, ב, ל, ו, מ, ש);
  // the longer the matching phrase relative to the name, the stronger ("customer invoices" is
  // open invoices more than customers).
  const tokens = norm(sheetName).split(' ').filter(Boolean);
  let best = 0;
  for (const w of names) {
    const want = norm(w).split(' ').filter(Boolean);
    for (let i = 0; i + want.length <= tokens.length; i++)
      if (
        want.every((x, k) => {
          const t = tokens[i + k] as string;
          return t === x || (t.length === x.length + 1 && /^[הבלומש]/.test(t) && t.slice(1) === x);
        })
      )
        best = Math.max(best, want.length);
  }
  const nameHit = best ? 0.7 + 0.3 * Math.min(1, best / Math.max(1, tokens.length)) : 0;
  return { score: reqHit * 0.6 + Math.min(allHit, 1) * 0.2 + nameHit * 0.35, mapping, missing };
}

const detectInput = z.object({
  companyId: z.uuid(),
  sheets: z
    .array(
      z.object({
        name: z.string().max(200),
        headers: z.array(z.string().max(200)).max(300),
      }),
    )
    .min(1)
    .max(50),
});

export function registerExcelMigration(deps: Deps): void {
  const { app, catalog } = deps;
  type JsonSchema = { properties?: Record<string, unknown>; required?: string[] };
  const schemaOf = (cmd: string) =>
    (catalog.describe().commands.find((c) => c.name === cmd)?.input ?? {}) as JsonSchema;
  const AGG_FIELDS = ['accountCode', 'debit', 'credit', 'currency', 'foreignAmount'];

  app.get<{ Querystring: { source?: string } }>('/v1/migration/guide', async (req, reply) => {
    const actor = await deps.actorOf(req, reply);
    if (!actor) return reply;
    const g = GUIDES[req.query.source ?? 'other'] ?? GUIDES['other'];
    return {
      sources: Object.entries(GUIDES).map(([key, v]) => ({ key, he: v.he, en: v.en })),
      steps: (g?.steps ?? []).map((s) => {
        const t = TARGETS.find((x) => x.command === s.target);
        return { ...s, name: t ? { he: t.he, en: t.en } : null };
      }),
    };
  });

  app.post('/v1/migration/detect', async (req, reply) => {
    const actor = (await deps.actorOf(req, reply)) as Actor | null;
    if (!actor) return reply;
    const x = detectInput.parse(req.body);
    if (!inCompany(actor.companyIds, x.companyId))
      return reply.code(403).send({ error: 'forbidden' });
    return {
      targets: TARGETS.map(({ command, he, en, order }) => ({ command, he, en, order })),
      sheets: x.sheets.map((sh) => {
        let second = 0;
        let best: {
          target: Target;
          score: number;
          mapping: Record<string, string>;
          missing: string[];
          fields: string[];
          required: string[];
        } | null = null;
        for (const t of TARGETS) {
          const agg = t.command === 'ledger.openingBalances';
          const schema = agg ? null : schemaOf(t.command);
          const fields = agg
            ? AGG_FIELDS
            : Object.keys(schema?.properties ?? {}).filter(
                (f) => f !== 'companyId' && f !== 'operationKey',
              );
          const required = agg
            ? ['accountCode']
            : (schema?.required ?? []).filter(
                (f) =>
                  f !== 'companyId' && f !== 'operationKey' && !(t.defaults && f in t.defaults),
              );
          const s = scoreSheet(sh.name, sh.headers, fields, required, t.names);
          if (!best || s.score > best.score) {
            second = best?.score ?? 0;
            best = { target: t, ...s, fields, required };
          } else if (s.score > second) second = s.score;
        }
        // Two targets almost as likely: say so instead of guessing confidently.
        const margin = (best?.score ?? 0) - second;
        const t = best?.target;
        const keyHeader = t?.keyField ? best?.mapping[t.keyField] : undefined;
        return {
          sheet: sh.name,
          target: best && best.score >= 0.45 ? t?.command : null,
          confidence: Math.min(margin < 0.08 ? 0.5 : 1, Number((best?.score ?? 0).toFixed(2))),
          mapping: best?.mapping ?? {},
          missing: best?.missing ?? [],
          keyColumn: keyHeader ?? null,
          defaults: t?.defaults ?? {},
          order: t?.order ?? 99,
          fields: best?.fields ?? [],
          required: best?.required ?? [],
        };
      }),
      synonyms: Object.keys(SYNONYMS).length,
    };
  });
}
