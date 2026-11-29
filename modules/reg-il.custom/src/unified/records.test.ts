import { describe, expect, it } from 'vitest';
import { LAYOUTS, docNumber, record } from './records.ts';

describe('unified file records (1.31)', () => {
  it('every layout adds up to its published length', () => {
    for (const [type, l] of Object.entries(LAYOUTS)) {
      const sum = l.fields.reduce((t, f) => t + f[2], 0);
      expect(sum, type).toBe(l.length);
    }
  });
  it('formats text, numbers and signed amounts per §1.6-§1.7', () => {
    const r = record('D110', {
      1250: 'D110',
      1251: 3,
      1252: '514000003',
      1253: 305,
      1254: docNumber('', 42),
      1255: 1,
      1260: 'ערכת מברגה',
      1263: 'יחידה',
      1264: '2',
      1265: '1245.65',
      1266: '-10',
      1267: '2481.30',
      1268: '18',
      1272: '20261120',
    });
    expect(r).toHaveLength(339);
    expect(r.slice(0, 4)).toBe('D110');
    expect(r.slice(4, 13)).toBe('000000003');
    expect(r.slice(25, 45)).toBe('00000000000000000042');
    expect(r.slice(223, 240)).toBe('+0000000000020000'); // quantity 2, 4 implied decimals
    expect(r.slice(240, 255)).toBe('+00000000124565'); // 1245.65
    expect(r.slice(255, 270)).toBe('-00000000001000'); // discount -10.00
    expect(r.slice(285, 289)).toBe('1800');
    expect(r.slice(93, 123).trimEnd()).toBe('ערכת מברגה');
  });
  it('zero is positive; too-large values are refused', () => {
    expect(record('SUMMARY', { 1050: 'C100', 1051: 7 })).toBe('C100000000000000007');
    expect(() => record('A100', { 1100: 'A100', 1101: '1234567890' })).toThrow(/does not fit/);
  });
});
