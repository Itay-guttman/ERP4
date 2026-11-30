import { describe, expect, it } from 'vitest';
import { dateOf, decimalOf } from './extract.ts';

describe('reading amounts and dates from documents', () => {
  it('reads the common number formats and refuses the rest', () => {
    expect(decimalOf('1,234.50')).toBe('1234.50');
    expect(decimalOf('1.234,50')).toBe('1234.50');
    expect(decimalOf('₪ 99')).toBe('99');
    expect(decimalOf('12,5')).toBe('12.5');
    expect(decimalOf('1.234')).toBe('1.234');
    expect(decimalOf('7.123')).toBe('7.123');
    expect(decimalOf('0125')).toBeNull();
    expect(decimalOf('12.345.678')).toBe('12345678');
    expect(decimalOf('0.75')).toBe('0.75');
    expect(decimalOf('-5')).toBeNull();
    expect(decimalOf('abc')).toBeNull();
    expect(decimalOf(null)).toBeNull();
  });
  it('accepts real calendar dates only', () => {
    expect(dateOf('2026-11-30')).toBe('2026-11-30');
    expect(dateOf('2026-02-30')).toBeNull();
    expect(dateOf('30/11/2026')).toBeNull();
  });
});
