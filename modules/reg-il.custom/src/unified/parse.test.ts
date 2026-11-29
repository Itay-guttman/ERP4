import { describe, expect, it } from 'vitest';
import { encodeIso88598 } from './encoding.ts';
import {
  openingTrialBalance,
  parseUnified,
  readRecord,
  roleOf,
  visualToLogical,
  decodeHebrew,
} from './parse.ts';
import { record } from './records.ts';

/** Reading a unified file another system wrote (Priority): what ERP4 writes, it reads back. */
describe('reading a unified file (מבנה אחיד)', () => {
  const lines = [
    record('A100', { 1100: 'A100', 1101: 1, 1102: '514000000', 1103: '1', 1104: '&OF1.31&' }),
    record('B110', {
      1400: 'B110',
      1401: 2,
      1402: '514000000',
      1403: '30001',
      1404: 'חנות כלים בעמ',
      1405: '300',
      1406: 'לקוחות',
      1409: 'תל אביב',
      1414: '1500.50',
      1415: '100',
      1416: '20',
      1419: '512345678',
    }),
    record('B110', {
      1400: 'B110',
      1401: 3,
      1402: '514000000',
      1403: '40001',
      1404: 'ספק חומרים',
      1405: '400',
      1406: 'ספקים',
      1414: '-800',
      1415: '0',
      1416: '0',
    }),
    record('M100', {
      1450: 'M100',
      1451: 4,
      1452: '514000000',
      1455: 'DRL-1',
      1456: 'מקדחה',
      1459: 'יחידה',
      1460: '12',
      1461: '5',
      1462: '2',
      1463: '150',
    }),
    record('B100', {
      1350: 'B100',
      1351: 5,
      1352: '514000000',
      1353: 77,
      1354: 1,
      1361: 'פתיחה',
      1362: '20260101',
      1363: '20260101',
      1364: '30001',
      1366: 2,
      1368: '1500.50',
      1375: '20260101',
    }),
    record('C100', {
      1200: 'C100',
      1201: 6,
      1202: '514000000',
      1203: 305,
      1204: 'IN00000000000000101',
      1205: '20260115',
      1207: 'חנות כלים בעמ',
      1215: '512345678',
      1221: '1000',
      1222: '180',
      1223: '1180',
      1225: '30001',
      1230: '20260115',
      1234: 1,
    }),
    record('D110', {
      1250: 'D110',
      1251: 7,
      1252: '514000000',
      1253: 305,
      1254: 'IN00000000000000101',
      1255: 1,
      1259: 'DRL-1',
      1260: 'מקדחה',
      1264: '2',
      1265: '500',
      1267: '1000',
      1268: '18',
      1272: '20260115',
      1273: 1,
    }),
  ];
  const file = encodeIso88598(lines.join('\r\n'));
  const f = parseUnified(file);

  it('reads accounts with their role, address and opening balance', () => {
    expect(f.vatId).toBe('514000000');
    expect(f.accounts).toHaveLength(2);
    expect(f.accounts[0]).toMatchObject({
      key: '30001',
      name: 'חנות כלים בעמ',
      role: 'customer',
      vatId: '512345678',
      city: 'תל אביב',
      opening: '1500.50',
    });
    expect(f.accounts[1]).toMatchObject({ key: '40001', role: 'vendor', opening: '-800.00' });
  });
  it('reads items, journal lines and documents with their lines', () => {
    expect(f.items[0]).toMatchObject({
      sku: 'DRL-1',
      name: 'מקדחה',
      opening: '12.00',
      cost: '150.00',
    });
    expect(f.entries[0]).toMatchObject({
      entry: '77',
      account: '30001',
      side: 'credit',
      amount: '1500.50',
      date: '2026-01-01',
    });
    expect(f.documents[0]).toMatchObject({
      type: '305',
      customerKey: '30001',
      amountBeforeVat: '1000.00',
      total: '1180.00',
      vat: '180.00',
      date: '2026-01-15',
    });
    expect(f.documents[0]?.lines[0]).toMatchObject({
      item: 'DRL-1',
      qty: '2.0000',
      total: '1000.00',
    });
  });
  it('keeps leading zeros in VAT ids and survives a malformed amount', () => {
    const g = parseUnified(
      encodeIso88598(
        [
          record('B110', {
            1400: 'B110',
            1401: 2,
            1402: '014000000',
            1403: '30002',
            1404: 'לקוח עם אפס',
            1405: '300',
            1406: 'זכאים שונים',
            1414: '0',
            1415: '0',
            1416: '0',
            1419: '012345678',
          }),
        ].join('\r\n'),
      ),
    );
    expect(g.accounts[0]).toMatchObject({ vatId: '012345678', role: 'ledger' });
    // An amount with a stray comma reads as 0 and is reported; it does not stop the file.
    const bad: number[] = [];
    const r = readRecord(
      '+00000012,45AB',
      {
        length: 14,
        fields: [
          [1, 'S', 12, 2],
          [2, 'X', 2],
        ],
      },
      (n) => bad.push(n),
    );
    expect(r).toEqual({ 1: '0.00', 2: 'AB' });
    expect(bad).toEqual([1]);
  });
  it('gives the opening trial balance (debit and credit sides)', () => {
    expect(openingTrialBalance(f)).toEqual([
      { account: '30001', name: 'חנות כלים בעמ', debit: '1500.50', credit: '0.00' },
      { account: '40001', name: 'ספק חומרים', debit: '0.00', credit: '800.00' },
    ]);
  });

  it('reads Priority’s default DOS Hebrew (code page 862, visual order) and "!" fillers', () => {
    // Visual order is what the old DOS files store: right-to-left text written reversed.
    const line = record('B110', {
      1400: 'B110',
      1401: 2,
      1402: '514000000',
      1403: '30001',
      1404: 'Customer Success תועש',
      1405: '203',
      1406: '(בכר+קסע) תוחוקל',
      1407: '!!!!!!!!!!',
      1409: 'ביבא לת',
      1414: '10',
    });
    // Re-encode the Hebrew letters as code page 862 (0x80..0x9A).
    const bytes = new Uint8Array(
      [...line].map((c) => {
        const cp = c.charCodeAt(0);
        return cp >= 0x05d0 && cp <= 0x05ea ? 0x80 + (cp - 0x05d0) : cp;
      }),
    );
    const f = parseUnified(bytes);
    expect(f.accounts[0]).toMatchObject({
      name: 'שעות Customer Success',
      trialName: 'לקוחות (עסק+רכב)',
      city: 'תל אביב',
      street: '',
      role: 'customer',
    });
    expect(visualToLogical('100-0')).toBe('100-0');
    expect(visualToLogical('ZIP 12 בכר')).toBe('רכב ZIP 12');
    expect(visualToLogical('31/10/25 - 01/08/25,הזוחל םולשת')).toBe(
      'תשלום לחוזה,01/08/25 - 31/10/25',
    );
    expect(visualToLogical('25% שיכל')).toBe('לכיש 25%');
    expect(visualToLogical('8.40$ טפוסורקימ')).toBe('מיקרוסופט 8.40$');
    expect(visualToLogical('Foo (Bar) ביבא')).toBe('אביב Foo (Bar)');
  });

  it('keeps a mostly-Latin Windows file as it is (curly quotes are not DOS Hebrew)', () => {
    const w = new Uint8Array([
      ...[...'Acme '].map((c) => c.charCodeAt(0)),
      0x93,
      ...[...'Best'].map((c) => c.charCodeAt(0)),
      0x94,
    ]);
    expect(decodeHebrew(w).visual).toBe(false);
  });

  it('tells customer and supplier groups by how their name starts', () => {
    expect(roleOf('לקוחות')).toBe('customer');
    expect(roleOf('לקוחות חו"ל')).toBe('customer');
    expect(roleOf('ספקים חו"ל')).toBe('vendor');
    expect(roleOf('Suppliers abroad')).toBe('vendor');
    expect(roleOf('ריבית לקוחות')).toBe('ledger');
    expect(roleOf('הנחות מספקים')).toBe('ledger');
    expect(roleOf('הנחות ללקוחות')).toBe('ledger');
    expect(roleOf('ספקיות')).toBe('ledger');
  });
});
