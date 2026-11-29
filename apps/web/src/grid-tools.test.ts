import { describe, expect, it } from 'vitest';
import { applyTools, type ColAccess } from './grid-tools.tsx';

const rows = [
  { id: '1', name: 'Apple', qty: 5, d: '2026-01-10' },
  { id: '2', name: 'banana', qty: 20, d: '2026-02-01' },
  { id: '3', name: '', qty: null, d: '' },
  { id: '4', name: 'Cherry', qty: 12, d: '2025-12-31' },
];
const col = (key: 'name' | 'qty' | 'd', kind: ColAccess['kind']): ColAccess => ({
  key,
  kind,
  raw: (r) => r[key],
  text: (r) => (r[key] === null || r[key] === undefined ? '' : String(r[key])),
});
const cols = [col('name', 'text'), col('qty', 'number'), col('d', 'date')];
const ids = (rs: { id: string }[]) => rs.map((r) => r.id);

describe('Excel-style table tools', () => {
  it('sorts A→Z and Z→A with blanks last', () => {
    expect(ids(applyTools(rows, cols, {}, { key: 'name', dir: 'asc' }))).toEqual([
      '1',
      '2',
      '4',
      '3',
    ]);
    expect(ids(applyTools(rows, cols, {}, { key: 'qty', dir: 'desc' }))).toEqual([
      '2',
      '4',
      '1',
      '3',
    ]);
    expect(ids(applyTools(rows, cols, {}, { key: 'd', dir: 'asc' }))).toEqual(['4', '1', '2', '3']);
  });
  it('filters by ticked values, blanks included', () => {
    expect(ids(applyTools(rows, cols, { name: { values: ['Apple', ''] } }, null))).toEqual([
      '1',
      '3',
    ]);
  });
  it('custom filters: text, number with And/Or, between, above average', () => {
    expect(
      ids(applyTools(rows, cols, { name: { conds: [{ op: 'begins', a: 'b' }] } }, null)),
    ).toEqual(['2']);
    expect(
      ids(
        applyTools(
          rows,
          cols,
          {
            qty: {
              conds: [
                { op: 'gt', a: '6' },
                { op: 'lt', a: '15' },
              ],
              join: 'and',
            },
          },
          null,
        ),
      ),
    ).toEqual(['4']);
    expect(
      ids(
        applyTools(
          rows,
          cols,
          {
            qty: {
              conds: [
                { op: 'lt', a: '6' },
                { op: 'gt', a: '15' },
              ],
              join: 'or',
            },
          },
          null,
        ),
      ),
    ).toEqual(['1', '2']);
    expect(
      ids(
        applyTools(
          rows,
          cols,
          { d: { conds: [{ op: 'between', a: '2026-01-01', b: '2026-01-31' }] } },
          null,
        ),
      ),
    ).toEqual(['1']);
    expect(ids(applyTools(rows, cols, { qty: { conds: [{ op: 'above' }] } }, null))).toEqual(['2']); // average 12.3
  });
});
