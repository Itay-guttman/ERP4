import { describe, expect, it } from 'vitest';
import { isAbroad, typeOfGroup, vatPart } from './MigrationAssistant.tsx';

describe("Priority's chart of accounts: type from the trial-balance group", () => {
  it('follows the Israeli numbering', () => {
    expect(typeOfGroup('100')).toBe('asset');
    expect(typeOfGroup('250')).toBe('liability');
    expect(typeOfGroup('300')).toBe('equity');
    expect(typeOfGroup('404')).toBe('income');
    expect(typeOfGroup('500')).toBe('expense');
    expect(typeOfGroup('650')).toBe('expense');
    expect(typeOfGroup('')).toBeNull();
    expect(typeOfGroup('ABC')).toBeNull();
  });

  it('opening vendor balances: 18% VAT inside for Israeli vendors, none abroad', () => {
    expect(vatPart(11800)).toBe('18.00');
    expect(vatPart(-1180000)).toBe('1800.00');
    expect(vatPart(100)).toBe('0.15');
    expect(isAbroad('ספקים חו"ל')).toBe(true);
    expect(isAbroad('Suppliers abroad')).toBe(true);
    expect(isAbroad('ספקים')).toBe(false);
  });
});
