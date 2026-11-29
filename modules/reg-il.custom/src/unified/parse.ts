import { Decimal } from 'decimal.js';
import { LAYOUTS } from './records.ts';

/**
 * Reads a unified file (מבנה אחיד 1.31) that another system produced, e.g. Priority's
 * BKMVDATA.TXT: accounts (B110), journal lines (B100), items (M100), document headers and lines
 * (C100, D110) and receipt lines (D120). The same record layouts that ERP4 writes are used to read
 * (docs/regulation/il/unified-file-131.md). Hebrew is ISO-8859-8 (logical order), or the old DOS
 * code page 862 in visual order, which Priority still writes by default.
 */

/** ISO-8859-8 bytes → text (0xE0..0xFA are א..ת). */
export function decodeIso88598(buf: Uint8Array): string {
  let out = '';
  for (const b of buf)
    out +=
      b >= 0xe0 && b <= 0xfa ? String.fromCharCode(0x05d0 + (b - 0xe0)) : String.fromCharCode(b);
  return out;
}

/**
 * File bytes → text, one character per byte so fixed-width records stay aligned. Hebrew in
 * ISO-8859-8 / Windows-1255 is 0xE0..0xFA; in DOS code page 862 it is 0x80..0x9A and stored in
 * visual (right-to-left reversed) order, which `visual` reports so text fields can be turned back.
 */
export function decodeHebrew(buf: Uint8Array): { text: string; visual: boolean } {
  // Hebrew words are runs of letters, so count adjacent letter pairs: a lone byte in 0x80..0x9A
  // in a Windows file (€, curly quotes, dashes) is not Hebrew.
  const dosLetter = (b: number | undefined) => b !== undefined && b >= 0x80 && b <= 0x9a;
  const isoLetter = (b: number | undefined) => b !== undefined && b >= 0xe0 && b <= 0xfa;
  let dos = 0;
  let iso = 0;
  for (let i = 0; i + 1 < buf.length; i++) {
    if (dosLetter(buf[i]) && dosLetter(buf[i + 1])) dos++;
    else if (isoLetter(buf[i]) && isoLetter(buf[i + 1])) iso++;
  }
  if (dos <= iso) return { text: decodeIso88598(buf), visual: false };
  let text = '';
  for (const b of buf)
    text +=
      b >= 0x80 && b <= 0x9a ? String.fromCharCode(0x05d0 + (b - 0x80)) : String.fromCharCode(b);
  return { text, visual: true };
}

const MIRROR: Record<string, string> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
  '<': '>',
  '>': '<',
};

/**
 * A field stored in visual order back to logical order: the whole text reversed (brackets
 * mirrored), then each left-to-right run put back in order. A run is a word with a Latin letter
 * or digit (with its own punctuation, %, $ and brackets), joined to the next word across one
 * space when either has a Latin letter ("Customer Success", "GITHUB 57$"); a spaced hyphen between
 * numbers ("01/08/25 - 31/10/25") separates runs. Text without Hebrew is returned as is.
 */
export function visualToLogical(s: string): string {
  if (!/[א-ת]/.test(s)) return s;
  const flip = (t: string) =>
    [...t]
      .reverse()
      .map((c) => MIRROR[c] ?? c)
      .join('');
  const rev = flip(s);
  // Words without Hebrew or spaces that start and end on a letter, digit, %, $, # or bracket.
  const word = /[A-Za-z0-9%$#()[\]{}](?:[^\sא-ת]*[A-Za-z0-9%$#()[\]{}])?/g;
  const spans: [number, number][] = [];
  for (const m of rev.matchAll(word)) {
    if (!/[A-Za-z0-9]/.test(m[0])) continue;
    const start = m.index;
    const end = start + m[0].length;
    const last = spans[spans.length - 1];
    if (
      last &&
      last[1] + 1 === start &&
      rev[last[1]] === ' ' &&
      /[A-Za-z]/.test(rev.slice(last[0], end))
    )
      last[1] = end;
    else spans.push([start, end]);
  }
  let out = '';
  let pos = 0;
  for (const [a, b] of spans) {
    out += rev.slice(pos, a) + flip(rev.slice(a, b));
    pos = b;
  }
  return out + rev.slice(pos);
}

type Layout = { length: number; fields: [number, string, number, number?][] };

/** Identifier fields (VAT / company ids): kept as written, leading zeros included. */
const ID_FIELDS = new Set([1102, 1215, 1402, 1419]);

/**
 * One record's fields by field number (text trimmed; numbers and amounts parsed). A malformed
 * number reads as 0 and is reported in `bad` instead of stopping the whole file.
 */
export function readRecord(
  line: string,
  layout: Layout,
  bad?: (field: number, raw: string) => void,
  visual = false,
): Record<number, string> {
  const out: Record<number, string> = {};
  let pos = 0;
  for (const [no, kind, len, dec] of layout.fields) {
    const raw = line.slice(pos, pos + len);
    pos += len;
    if (kind === 'X') {
      // Priority fills some empty text fields with "!".
      const v = raw.trim().replace(/^!+$/, '');
      out[no] = visual ? visualToLogical(v) : v;
    } else if (kind === '9') {
      const v = raw.trim();
      if (ID_FIELDS.has(no)) out[no] = /^0*$/.test(v) ? '' : v.padStart(9, '0');
      else out[no] = v.replace(/^0+(?=\d)/, '');
    } else {
      // S: sign + digits with implied decimals; U: digits with implied decimals.
      const sign = kind === 'S' ? (raw[0] === '-' ? -1 : 1) : 1;
      let digits = (kind === 'S' ? raw.slice(1) : raw).trim() || '0';
      if (!/^\d+$/.test(digits)) {
        bad?.(no, raw);
        digits = '0';
      }
      out[no] = new Decimal(digits)
        .div(new Decimal(10).pow(dec ?? 0))
        .times(sign)
        .toFixed(dec ?? 0);
    }
  }
  return out;
}

const ymd = (v: string | undefined) =>
  v && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : null;

export interface UnifiedAccount {
  key: string;
  name: string;
  trialCode: string;
  trialName: string;
  vatId: string | null;
  street: string;
  city: string;
  country: string | null;
  parent: string | null;
  opening: string;
  debits: string;
  credits: string;
  /** customer / vendor / ledger, from the trial-balance group (Priority names it). */
  role: 'customer' | 'vendor' | 'ledger';
}
export interface UnifiedItem {
  sku: string;
  name: string;
  uom: string;
  opening: string;
  stockIn: string;
  stockOut: string;
  cost: string | null;
}
export interface UnifiedEntryLine {
  entry: string;
  line: number;
  date: string | null;
  valueDate: string | null;
  account: string;
  side: 'debit' | 'credit';
  amount: string;
  currency: string | null;
  foreignAmount: string | null;
  details: string;
  reference: string;
}
export interface UnifiedDocument {
  type: string;
  number: string;
  date: string | null;
  customerKey: string;
  customerName: string;
  vatId: string | null;
  amountBeforeVat: string;
  total: string;
  vat: string;
  currency: string | null;
  lines: { item: string; description: string; qty: string; price: string; total: string }[];
}

export interface UnifiedFile {
  vatId: string | null;
  counts: Record<string, number>;
  accounts: UnifiedAccount[];
  items: UnifiedItem[];
  entries: UnifiedEntryLine[];
  documents: UnifiedDocument[];
  warnings: string[];
}

/** How an account's trial-balance group reads: customers and suppliers in Hebrew or English. */
/**
 * A first guess only: groups named for customers or suppliers. Anything else (e.g. "זכאים שונים",
 * VAT, salaries) is a ledger account; the person confirms or changes the role per group.
 */
export function roleOf(trialName: string): UnifiedAccount['role'] {
  // The group's name starts with it: "ספקים חו\"ל" is suppliers, "ריבית לקוחות" (income) and
  // "הנחות מספקים" are not.
  const t = trialName.trim().toLowerCase();
  if (/^(לקוחות|לקוח)(?![א-ת])|^customers?\b/.test(t)) return 'customer';
  if (/^(ספקים|ספק)(?![א-ת])|^(suppliers?|vendors?)\b/.test(t)) return 'vendor';
  return 'ledger';
}

export function parseUnified(bkmvdata: Uint8Array | string): UnifiedFile {
  const { text, visual } =
    typeof bkmvdata === 'string' ? { text: bkmvdata, visual: false } : decodeHebrew(bkmvdata);
  const L = LAYOUTS as unknown as Record<string, Layout>;
  const out: UnifiedFile = {
    vatId: null,
    counts: {},
    accounts: [],
    items: [],
    entries: [],
    documents: [],
    warnings: [],
  };
  const docs = new Map<string, UnifiedDocument>();
  const byLink = new Map<string, UnifiedDocument>();
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 4);
    out.counts[code] = (out.counts[code] ?? 0) + 1;
    const layout = L[code];
    if (!layout) continue;
    if (raw.length < layout.length - 2)
      out.warnings.push(
        `${code} line ${out.counts[code]} is ${raw.length} long, expected ${layout.length}`,
      );
    const r = readRecord(
      raw.padEnd(layout.length, ' '),
      layout,
      (no, v) =>
        out.warnings.push(
          `${code} line ${out.counts[code]}: field ${no} is not a number (${v.trim()})`,
        ),
      visual,
    );
    if (code === 'A100') out.vatId = r[1102] || out.vatId;
    if (code === 'B110') {
      const vat = r[1419] || null;
      out.accounts.push({
        key: r[1403] ?? '',
        name: r[1404] ?? '',
        trialCode: r[1405] ?? '',
        trialName: r[1406] ?? '',
        vatId: vat,
        street: [r[1407], r[1408]].filter(Boolean).join(' '),
        city: r[1409] ?? '',
        country: r[1412] || null,
        parent: r[1413] || null,
        opening: r[1414] ?? '0',
        debits: r[1415] ?? '0',
        credits: r[1416] ?? '0',
        role: roleOf(r[1406] ?? ''),
      });
    } else if (code === 'M100') {
      out.items.push({
        sku: r[1455] ?? '',
        name: r[1456] ?? '',
        uom: r[1459] || 'יחידה',
        opening: r[1460] ?? '0',
        stockIn: r[1461] ?? '0',
        stockOut: r[1462] ?? '0',
        cost: r[1463] && r[1463] !== '0.00' ? r[1463] : null,
      });
    } else if (code === 'B100') {
      out.entries.push({
        entry: r[1353] ?? '',
        line: Number(r[1354] ?? 0),
        date: ymd(r[1362]),
        valueDate: ymd(r[1363]),
        account: r[1364] ?? '',
        side: r[1366] === '2' ? 'credit' : 'debit',
        amount: r[1368] ?? '0',
        currency: r[1367] || null,
        foreignAmount: r[1369] && r[1369] !== '0.00' ? r[1369] : null,
        details: r[1361] ?? '',
        reference: r[1357] ?? '',
      });
    } else if (code === 'C100') {
      if (r[1228] === '1') continue; // a cancelled document
      const d: UnifiedDocument = {
        type: r[1203] ?? '',
        number: r[1204] ?? '',
        // The date printed on the document (1230), or its production date (1205).
        date: ymd(r[1230]) ?? ymd(r[1205]),
        customerKey: r[1225] ?? '',
        customerName: r[1207] ?? '',
        vatId: r[1215] || null,
        amountBeforeVat: r[1221] ?? '0',
        total: r[1223] ?? '0',
        vat: r[1222] ?? '0',
        currency: r[1218] || null,
        lines: [],
      };
      docs.set(`${d.type}:${d.number}`, d);
      if (r[1234]) byLink.set(r[1234], d);
      out.documents.push(d);
    } else if (code === 'D110') {
      const d = (r[1273] && byLink.get(r[1273])) || docs.get(`${r[1253]}:${r[1254]}`);
      d?.lines.push({
        item: r[1259] ?? '',
        description: r[1260] ?? '',
        qty: r[1264] ?? '0',
        price: r[1265] ?? '0',
        total: r[1267] ?? '0',
      });
    }
  }
  return out;
}

/** The trial balance at the start of the file's period (B110 opening balances). */
export function openingTrialBalance(
  f: UnifiedFile,
): { account: string; name: string; debit: string; credit: string }[] {
  return f.accounts
    .filter((a) => !new Decimal(a.opening).isZero())
    .map((a) => {
      const v = new Decimal(a.opening);
      return {
        account: a.key,
        name: a.name,
        debit: v.gt(0) ? v.toFixed(2) : '0.00',
        credit: v.lt(0) ? v.abs().toFixed(2) : '0.00',
      };
    });
}
