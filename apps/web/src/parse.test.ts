import { describe, expect, it } from 'vitest';
import { parseDelimited } from './MigrationPage.tsx';

describe('parseDelimited', () => {
  it('reads CSV with quotes, a BOM and Hebrew', () => {
    const rows = parseDelimited(
      '﻿קוד,שם,"הערה"\r\nC1,"כלי עבודה, בע""מ",x\r\n\r\nC2,חומרי בניין,\r\n',
    );
    expect(rows).toEqual([
      { קוד: 'C1', שם: 'כלי עבודה, בע"מ', הערה: 'x' },
      { קוד: 'C2', שם: 'חומרי בניין', הערה: '' },
    ]);
  });
  it('reads tab-separated rows pasted from Excel', () => {
    expect(parseDelimited('CUSTNAME\tCUSTDES\nC1\tלקוח')).toEqual([
      { CUSTNAME: 'C1', CUSTDES: 'לקוח' },
    ]);
  });
});
