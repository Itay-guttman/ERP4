import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownAZ,
  ArrowUpAZ,
  EyeOff,
  FilterX,
  ListFilter,
  MoreVertical,
  Pencil,
} from 'lucide-react';
import { input } from './ui.tsx';

/**
 * Excel-style table tools: sort, filter by values (search, Select All, Blanks) and the custom
 * filters Excel offers per column type (text, number, date), with two conditions joined by
 * And / Or. Filters live on the screen while you work (like an Excel sheet), per column.
 */

export type ColKind = 'text' | 'number' | 'date';

export type Op =
  | 'eq'
  | 'ne'
  | 'begins'
  | 'notBegins'
  | 'ends'
  | 'notEnds'
  | 'contains'
  | 'notContains'
  | 'gt'
  | 'ge'
  | 'lt'
  | 'le'
  | 'between'
  | 'top10'
  | 'bottom10'
  | 'above'
  | 'below'
  | 'today'
  | 'yesterday'
  | 'tomorrow'
  | 'thisWeek'
  | 'thisMonth'
  | 'lastMonth'
  | 'nextMonth'
  | 'thisYear'
  | 'lastYear'
  | 'ytd';

export interface Cond {
  op: Op;
  a?: string;
  b?: string;
}

export interface ColFilter {
  /** Values kept (the checklist); undefined keeps all. '' stands for blanks. */
  values?: string[];
  /** Custom filter: one or two conditions. */
  conds?: Cond[];
  join?: 'and' | 'or';
}

export interface Sort {
  key: string;
  dir: 'asc' | 'desc';
}

/** The custom filters Excel lists for each kind of column. */
export const OPS: Record<ColKind, Op[]> = {
  text: ['eq', 'ne', 'begins', 'notBegins', 'ends', 'notEnds', 'contains', 'notContains'],
  number: ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'between', 'top10', 'bottom10', 'above', 'below'],
  date: [
    'eq',
    'gt',
    'lt',
    'between',
    'today',
    'yesterday',
    'tomorrow',
    'thisWeek',
    'thisMonth',
    'lastMonth',
    'nextMonth',
    'thisYear',
    'lastYear',
    'ytd',
  ],
};
/** Operators that take no value. */
const NO_VALUE: Op[] = [
  'top10',
  'bottom10',
  'above',
  'below',
  'today',
  'yesterday',
  'tomorrow',
  'thisWeek',
  'thisMonth',
  'lastMonth',
  'nextMonth',
  'thisYear',
  'lastYear',
  'ytd',
];
export const needsValue = (op: Op) => !NO_VALUE.includes(op);

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Does one condition hold for a cell? `all` is the column's numbers (top 10, average). */
export function test(kind: ColKind, raw: unknown, text: string, c: Cond, all: number[]): boolean {
  const t = text.toLowerCase();
  const a = (c.a ?? '').toLowerCase();
  if (kind === 'text' || (kind !== 'number' && kind !== 'date')) {
    switch (c.op) {
      case 'eq':
        return t === a;
      case 'ne':
        return t !== a;
      case 'begins':
        return t.startsWith(a);
      case 'notBegins':
        return !t.startsWith(a);
      case 'ends':
        return t.endsWith(a);
      case 'notEnds':
        return !t.endsWith(a);
      case 'contains':
        return t.includes(a);
      case 'notContains':
        return !t.includes(a);
      default:
        return true;
    }
  }
  if (kind === 'number') {
    if (raw === null || raw === undefined || raw === '') return c.op === 'ne';
    const n = Number(raw);
    const x = Number(c.a);
    const y = Number(c.b);
    const sorted = [...all].sort((p, q) => q - p);
    const avg = all.length ? all.reduce((s, v) => s + v, 0) / all.length : 0;
    switch (c.op) {
      case 'eq':
        return n === x;
      case 'ne':
        return n !== x;
      case 'gt':
        return n > x;
      case 'ge':
        return n >= x;
      case 'lt':
        return n < x;
      case 'le':
        return n <= x;
      case 'between':
        return n >= Math.min(x, y) && n <= Math.max(x, y);
      case 'top10':
        return sorted.length > 0 && n >= (sorted[Math.min(9, sorted.length - 1)] as number);
      case 'bottom10': {
        const asc = [...all].sort((p, q) => p - q);
        return asc.length > 0 && n <= (asc[Math.min(9, asc.length - 1)] as number);
      }
      case 'above':
        return n > avg;
      case 'below':
        return n < avg;
      default:
        return true;
    }
  }
  // Dates: compared as YYYY-MM-DD.
  const d = typeof raw === 'string' ? raw.slice(0, 10) : '';
  if (!d) return false;
  const now = new Date();
  const today = iso(now);
  const shift = (days: number) => {
    const x = new Date(now);
    x.setDate(x.getDate() + days);
    return iso(x);
  };
  const ym = (offset: number) => {
    const x = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    return iso(x).slice(0, 7);
  };
  switch (c.op) {
    case 'eq':
      return d === c.a;
    case 'gt':
      return d > (c.a ?? '');
    case 'lt':
      return d < (c.a ?? '');
    case 'between': {
      const [lo, hi] = [c.a ?? '', c.b ?? ''].sort();
      return d >= (lo as string) && d <= (hi as string);
    }
    case 'today':
      return d === today;
    case 'yesterday':
      return d === shift(-1);
    case 'tomorrow':
      return d === shift(1);
    case 'thisWeek': {
      const start = shift(-now.getDay());
      const end = shift(6 - now.getDay());
      return d >= start && d <= end;
    }
    case 'thisMonth':
      return d.slice(0, 7) === ym(0);
    case 'lastMonth':
      return d.slice(0, 7) === ym(-1);
    case 'nextMonth':
      return d.slice(0, 7) === ym(1);
    case 'thisYear':
      return d.slice(0, 4) === String(now.getFullYear());
    case 'lastYear':
      return d.slice(0, 4) === String(now.getFullYear() - 1);
    case 'ytd':
      return d.slice(0, 4) === String(now.getFullYear()) && d <= today;
    default:
      return true;
  }
}

export interface ColAccess {
  key: string;
  kind: ColKind;
  raw: (r: Record<string, unknown>) => unknown;
  text: (r: Record<string, unknown>) => string;
}

/** Rows that pass every column's filter, then sorted. */
export function applyTools<R extends Record<string, unknown>>(
  rows: R[],
  cols: ColAccess[],
  filters: Record<string, ColFilter>,
  sort: Sort | null,
): R[] {
  let out = rows;
  for (const c of cols) {
    const f = filters[c.key];
    if (!f) continue;
    const nums =
      c.kind === 'number'
        ? rows
            .map((r) => c.raw(r))
            .filter((v) => v !== null && v !== undefined && v !== '')
            .map(Number)
        : [];
    out = out.filter((r) => {
      const text = c.text(r);
      if (f.values && !f.values.includes(text)) return false;
      if (f.conds?.length) {
        const res = f.conds.map((k) => test(c.kind, c.raw(r), text, k, nums));
        return f.join === 'or' ? res.some(Boolean) : res.every(Boolean);
      }
      return true;
    });
  }
  if (sort) {
    const c = cols.find((x) => x.key === sort.key);
    if (c) {
      const k = sort.dir === 'asc' ? 1 : -1;
      out = [...out].sort((p, q) => {
        const a = c.kind === 'text' ? c.text(p) : c.raw(p);
        const b = c.kind === 'text' ? c.text(q) : c.raw(q);
        const ea = a === null || a === undefined || a === '';
        const eb = b === null || b === undefined || b === '';
        // Blanks go last either way (as in Excel).
        if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
        if (c.kind === 'number') return (Number(a) - Number(b)) * k;
        return String(a).localeCompare(String(b), undefined, { numeric: true }) * k;
      });
    }
  }
  return out;
}

export const isActive = (f: ColFilter | undefined) =>
  Boolean(f && (f.values !== undefined || f.conds?.length));

/** The ⋮ menu of a column header: sort, filter (values and custom), rename, hide. */
export function ColumnMenu({
  label,
  kind,
  values,
  filter,
  sort,
  onSort,
  onFilter,
  onRename,
  onHide,
  statusStyle,
  onStatusStyle,
}: {
  label: string;
  kind: ColKind;
  /** Status columns: how they look (fill like monday, or a pill). */
  statusStyle?: 'fill' | 'pill' | undefined;
  onStatusStyle?: ((s: 'fill' | 'pill') => void) | undefined;
  /** Every distinct shown text of this column (before its own filter). */
  values: string[];
  filter: ColFilter | undefined;
  sort: 'asc' | 'desc' | null;
  onSort: (dir: 'asc' | 'desc' | null) => void;
  onFilter: (f: ColFilter | undefined) => void;
  onRename?: (() => void) | undefined;
  onHide?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const active = isActive(filter);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (panel.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node))
        return;
      setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const toggle = () => {
    const r = btn.current?.getBoundingClientRect();
    if (r) {
      const w = 280;
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left - w / 2));
      setPos({ top: r.bottom + 4, left });
    }
    setOpen((o) => !o);
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label={t('grid.menu')}
        title={t('grid.menu')}
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-hover ${active || sort ? 'text-brand' : 'text-subtle opacity-0 group-hover/th:opacity-100'} ${open ? 'bg-hover opacity-100' : ''}`}
      >
        {active ? <ListFilter size={12} /> : <MoreVertical size={13} />}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            className="fixed z-50 w-[280px] rounded-lg border border-line bg-panel p-1 text-[13px] text-fg shadow-xl"
            style={{ top: pos.top, left: pos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            <MenuBody
              label={label}
              kind={kind}
              values={values}
              filter={filter}
              sort={sort}
              onSort={(d) => {
                onSort(d);
                setOpen(false);
              }}
              onFilter={(f) => {
                onFilter(f);
                setOpen(false);
              }}
              onRename={
                onRename
                  ? () => {
                      setOpen(false);
                      onRename();
                    }
                  : undefined
              }
              onHide={
                onHide
                  ? () => {
                      setOpen(false);
                      onHide();
                    }
                  : undefined
              }
              onCancel={() => setOpen(false)}
              statusStyle={statusStyle}
              onStatusStyle={
                onStatusStyle
                  ? (st) => {
                      onStatusStyle(st);
                      setOpen(false);
                    }
                  : undefined
              }
            />
          </div>,
          document.body,
        )}
    </>
  );
}

function MenuBody({
  label,
  kind,
  values,
  filter,
  sort,
  onSort,
  onFilter,
  onRename,
  onHide,
  onCancel,
  statusStyle,
  onStatusStyle,
}: {
  statusStyle?: 'fill' | 'pill' | undefined;
  onStatusStyle?: ((s: 'fill' | 'pill') => void) | undefined;
  label: string;
  kind: ColKind;
  values: string[];
  filter: ColFilter | undefined;
  sort: 'asc' | 'desc' | null;
  onSort: (dir: 'asc' | 'desc' | null) => void;
  onFilter: (f: ColFilter | undefined) => void;
  onRename?: (() => void) | undefined;
  onHide?: (() => void) | undefined;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [custom, setCustom] = useState(Boolean(filter?.conds?.length));
  const all = useMemo(
    () =>
      [...new Set(values)].sort((a, b) =>
        a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, undefined, { numeric: true }),
      ),
    [values],
  );
  const [kept, setKept] = useState<Set<string>>(() => new Set(filter?.values ?? all));
  const [conds, setConds] = useState<Cond[]>(
    () => filter?.conds ?? [{ op: kind === 'text' ? 'contains' : 'eq' }],
  );
  const [join, setJoin] = useState<'and' | 'or'>(filter?.join ?? 'and');
  const shown = all.filter((v) => !q || v.toLowerCase().includes(q.toLowerCase()));
  const allOn = shown.every((v) => kept.has(v));
  const sortLabels: Record<ColKind, [string, string]> = {
    text: [t('grid.sortAZ'), t('grid.sortZA')],
    number: [t('grid.sortSmall'), t('grid.sortLarge')],
    date: [t('grid.sortOld'), t('grid.sortNew')],
  };
  const item =
    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-hover disabled:opacity-40';

  const ok = () => {
    if (custom) {
      const cs = conds.filter((c) => !needsValue(c.op) || (c.a ?? '') !== '');
      onFilter(cs.length ? { conds: cs, join } : undefined);
      return;
    }
    // With a search, Excel keeps only what the search shows (and was ticked).
    const keep = q ? shown.filter((v) => kept.has(v)) : all.filter((v) => kept.has(v));
    onFilter(keep.length === all.length && !q ? undefined : { values: keep });
  };

  const condRow = (i: number) => {
    const c = conds[i] ?? { op: 'eq' as Op };
    const set = (x: Partial<Cond>) =>
      setConds((cs) => {
        const next = [...cs];
        next[i] = { ...c, ...x };
        return next;
      });
    const type = kind === 'date' ? 'date' : kind === 'number' ? 'number' : 'text';
    return (
      <div className="grid gap-1">
        <select
          className={`${input} h-7 w-full`}
          value={c.op}
          onChange={(e) => set({ op: e.target.value as Op })}
        >
          {i === 1 && <option value="">—</option>}
          {OPS[kind].map((o) => (
            <option key={o} value={o}>
              {t(
                `grid.op.${kind === 'date' && o === 'gt' ? 'after' : kind === 'date' && o === 'lt' ? 'before' : o}` as never,
              )}
            </option>
          ))}
        </select>
        {needsValue(c.op) && (
          <div className="flex gap-1">
            <input
              type={type}
              dir={kind === 'text' ? undefined : 'ltr'}
              className={`${input} h-7 min-w-0 flex-1`}
              value={c.a ?? ''}
              onChange={(e) => set({ a: e.target.value })}
              list={kind === 'text' ? 'grid-values' : undefined}
            />
            {c.op === 'between' && (
              <input
                type={type}
                dir="ltr"
                className={`${input} h-7 min-w-0 flex-1`}
                value={c.b ?? ''}
                onChange={(e) => set({ b: e.target.value })}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="grid gap-0.5">
      <button type="button" className={item} onClick={() => onSort('asc')}>
        <ArrowDownAZ size={14} className="text-muted" />
        <span className={sort === 'asc' ? 'font-medium' : ''}>{sortLabels[kind][0]}</span>
      </button>
      <button type="button" className={item} onClick={() => onSort('desc')}>
        <ArrowUpAZ size={14} className="text-muted" />
        <span className={sort === 'desc' ? 'font-medium' : ''}>{sortLabels[kind][1]}</span>
      </button>
      {sort && (
        <button type="button" className={`${item} text-muted`} onClick={() => onSort(null)}>
          <span className="w-[14px]" />
          {t('grid.clearSort')}
        </button>
      )}
      <div className="my-1 border-t border-line" />
      <button
        type="button"
        className={item}
        disabled={!isActive(filter)}
        onClick={() => onFilter(undefined)}
      >
        <FilterX size={14} className="text-muted" />
        {t('grid.clearFilter', { col: label })}
      </button>
      <button type="button" className={item} onClick={() => setCustom((x) => !x)}>
        <ListFilter size={14} className="text-muted" />
        <span className={custom ? 'font-medium' : ''}>{t(`grid.filters.${kind}` as never)}</span>
      </button>

      {custom ? (
        <div className="grid gap-2 rounded-md bg-hover/50 p-2">
          <div className="text-[11px] text-muted">{t('grid.showRows')}</div>
          {condRow(0)}
          <div className="flex gap-3 text-[12px]">
            {(['and', 'or'] as const).map((j) => (
              <label key={j} className="flex items-center gap-1">
                <input type="radio" checked={join === j} onChange={() => setJoin(j)} />
                {t(`grid.${j}`)}
              </label>
            ))}
          </div>
          {conds[1] ? (
            condRow(1)
          ) : (
            <button
              type="button"
              className="text-start text-[12px] text-brand"
              onClick={() => setConds((cs) => [...cs, { op: kind === 'text' ? 'contains' : 'eq' }])}
            >
              + {t('grid.addCond')}
            </button>
          )}
          <datalist id="grid-values">
            {all.slice(0, 200).map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>
      ) : (
        <div className="grid gap-1.5 px-1 pb-1 pt-1.5">
          <input
            autoFocus
            className={`${input} h-7 w-full`}
            placeholder={t('grid.search')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="max-h-56 overflow-auto rounded-md border border-line py-1">
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-hover">
              <input
                type="checkbox"
                checked={allOn}
                onChange={() =>
                  setKept((k) => {
                    const next = new Set(k);
                    for (const v of shown) {
                      if (allOn) next.delete(v);
                      else next.add(v);
                    }
                    return next;
                  })
                }
              />
              <span>({q ? t('grid.selectResults') : t('grid.selectAll')})</span>
            </label>
            {shown.slice(0, 1000).map((v) => (
              <label key={v} className="flex items-center gap-2 px-2 py-0.5 hover:bg-hover">
                <input
                  type="checkbox"
                  checked={kept.has(v)}
                  onChange={() =>
                    setKept((k) => {
                      const next = new Set(k);
                      if (next.has(v)) next.delete(v);
                      else next.add(v);
                      return next;
                    })
                  }
                />
                <span className="truncate">{v === '' ? `(${t('grid.blanks')})` : v}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="flex justify-end gap-1.5 px-1 pb-1 pt-1">
        <button
          type="button"
          className="h-7 rounded-md bg-primary px-3 text-[12px] font-medium text-primary-fg"
          onClick={ok}
        >
          {t('grid.ok')}
        </button>
        <button
          type="button"
          className="h-7 rounded-md border border-line px-3 text-[12px] hover:bg-hover"
          onClick={onCancel}
        >
          {t('grid.cancel')}
        </button>
      </div>
      {statusStyle && onStatusStyle && (
        <>
          <div className="my-1 border-t border-line" />
          <div className="px-2 pb-1 text-[11px] text-muted">{t('status.style')}</div>
          <div className="grid grid-cols-2 gap-1.5 px-1">
            {(['fill', 'pill'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => onStatusStyle(st)}
                className={`flex h-9 items-center justify-center rounded-md border ${statusStyle === st ? 'border-brand' : 'border-line hover:bg-hover'}`}
              >
                {st === 'fill' ? (
                  <span className="h-full w-full rounded-[5px] bg-[#00c875] py-2 text-center text-[11px] font-medium text-white">
                    {t('status.fill')}
                  </span>
                ) : (
                  <span className="rounded-full bg-[#00c875] px-2.5 py-0.5 text-[11px] font-medium text-white">
                    {t('status.pill')}
                  </span>
                )}
              </button>
            ))}
          </div>
        </>
      )}
      {(onRename || onHide) && <div className="my-1 border-t border-line" />}
      {onRename && (
        <button type="button" className={item} onClick={onRename}>
          <Pencil size={14} className="text-muted" />
          {t('grid.rename')}
        </button>
      )}
      {onHide && (
        <button type="button" className={item} onClick={onHide}>
          <EyeOff size={14} className="text-muted" />
          {t('grid.hide')}
        </button>
      )}
    </div>
  );
}
