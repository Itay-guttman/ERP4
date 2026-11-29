import { describe, expect, it } from 'vitest';
import { compute } from './Dashboards.tsx';
import { parseCsv } from './ExcelImport.tsx';

const base = { title: 'Total', source: 'ar.invoice', filters: [], limit: 10 } as const;

describe('dashboard figures', () => {
  it('never adds different currencies together', () => {
    const rows = [
      { total: '100', currency: 'ILS', status: 'open' },
      { total: '50', currency: 'USD', status: 'open' },
      { total: '20', currency: 'ILS', status: 'paid' },
    ] as never[];
    expect(compute({ ...base, kind: 'kpi', agg: 'sum', value: 'total' } as never, rows)).toEqual([
      { label: 'ILS', value: 120 },
      { label: 'USD', value: 50 },
    ]);
    expect(
      compute({ ...base, kind: 'bar', agg: 'count', groupBy: 'status' } as never, rows),
    ).toEqual([
      { label: 'open', value: 2 },
      { label: 'paid', value: 1 },
    ]);
  });
});

describe('CSV', () => {
  it('keeps separators and line breaks inside quotes', () => {
    expect(parseCsv('code,name\nC1,"Cohen, Levi"\nC2,"two\nlines ""q"""\n', ',')).toEqual([
      ['code', 'name'],
      ['C1', 'Cohen, Levi'],
      ['C2', 'two\nlines "q"'],
    ]);
  });
});
