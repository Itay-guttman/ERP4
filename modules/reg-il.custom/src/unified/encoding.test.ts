import { describe, expect, it } from 'vitest';
import { encodeIso88598, sanitize } from './encoding.ts';

describe('ISO-8859-8', () => {
  it('maps Hebrew letters to 0xE0..0xFA and keeps one byte per character', () => {
    const b = encodeIso88598('אבת A1');
    expect([...b]).toEqual([0xe0, 0xe1, 0xfa, 0x20, 0x41, 0x31]);
  });
  it('sanitizes niqqud, smart quotes and newlines', () => {
    expect(sanitize('שָׁלוֹם “בע״מ”\n')).toBe('שלום "בע"מ" ');
  });
});
