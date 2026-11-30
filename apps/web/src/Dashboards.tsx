import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, Plus, Sparkles, Trash2 } from 'lucide-react';
import { call, command, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { button, input } from './ui.tsx';
import { RefLabels, loc, useUiModules, type Row } from './ModulePages.tsx';
import { useSources, type SField, type Source } from './Screen.tsx';
import { useDrill } from './drill-context.ts';

/**
 * Dashboards and reports: widgets computed from the screens' read-only lists (the rows each person
 * may see), built from a question in plain language or by hand, and saved per company.
 */

interface Widget {
  id: string;
  title: string;
  kind: 'kpi' | 'bar' | 'line' | 'pie' | 'table';
  source: string;
  groupBy?: string | undefined;
  byMonth?: boolean | undefined;
  value?: string | undefined;
  agg: 'count' | 'sum' | 'avg';
  filters: { field: string; op: 'eq' | 'neq' | 'gt' | 'lt' | 'contains'; value: string }[];
  limit: number;
}
interface Dashboard {
  id: string;
  name: string;
  widgets: Widget[];
}

const uid = () => Math.random().toString(36).slice(2, 10);

/** A starting dashboard, so the page is useful before anyone builds one. Titles in the UI language. */
const starter = (t: (key: string) => string): Widget[] => [
  {
    id: 's1',
    title: t('dash.starter.s1'),
    kind: 'line',
    source: 'ar.invoice',
    groupBy: 'issue_date',
    byMonth: true,
    value: 'total',
    agg: 'sum',
    filters: [{ field: 'doc_type', op: 'eq', value: 'tax_invoice' }],
    limit: 12,
  },
  {
    id: 's2',
    title: t('dash.starter.s2'),
    kind: 'bar',
    source: 'ar.invoice',
    groupBy: 'customer_id',
    value: 'total',
    agg: 'sum',
    filters: [{ field: 'doc_type', op: 'eq', value: 'tax_invoice' }],
    limit: 8,
  },
  {
    id: 's3',
    title: t('dash.starter.s3'),
    kind: 'pie',
    source: 'sales.so',
    groupBy: 'status',
    agg: 'count',
    filters: [],
    limit: 6,
  },
  {
    id: 's4',
    title: t('dash.starter.s4'),
    kind: 'kpi',
    source: 'ar.invoice',
    value: 'open',
    agg: 'sum',
    filters: [{ field: 'pay_status', op: 'neq', value: 'paid' }],
    limit: 1,
  },
  {
    id: 's5',
    title: t('dash.starter.s5'),
    kind: 'bar',
    source: 'inv.position',
    groupBy: 'warehouse_id',
    value: 'value',
    agg: 'sum',
    filters: [],
    limit: 8,
  },
];

function keep(r: Row, f: Widget['filters'][number]) {
  const v = r[f.field];
  const s = v === null || v === undefined ? '' : String(v);
  switch (f.op) {
    case 'eq':
      return s === f.value;
    case 'neq':
      return s !== f.value;
    case 'gt':
      return Number(s) > Number(f.value);
    case 'lt':
      return Number(s) < Number(f.value);
    case 'contains':
      return s.toLowerCase().includes(f.value.toLowerCase());
  }
}

/** Drill-down: the rows behind one bar, slice, row or KPI of a widget. */
export function rowsFor(w: Widget, rows: Row[], key: string): Row[] {
  let kept = rows.filter((r) => w.filters.every((f) => keep(r, f)));
  const ccys = new Set(
    w.agg === 'count'
      ? []
      : kept.map((r) => r['currency']).filter((c) => typeof c === 'string' && c),
  );
  let k = key;
  if (ccys.size > 1) {
    if (w.kind === 'kpi' || !w.groupBy) return kept.filter((r) => r['currency'] === key);
    const i = key.lastIndexOf(' · ');
    const c = key.slice(i + 3);
    k = key.slice(0, i);
    kept = kept.filter((r) => r['currency'] === c);
  }
  if (w.kind === 'kpi' || !w.groupBy) return kept;
  const by = w.groupBy;
  return kept.filter((r) => {
    const raw = r[by];
    const g =
      raw === null || raw === undefined || raw === ''
        ? '—'
        : w.byMonth
          ? String(raw).slice(0, 7)
          : String(raw);
    return g === k;
  });
}

/**
 * Group, aggregate and sort: the series a chart draws. Money in different currencies is never
 * added together: when the rows hold more than one currency, each currency is its own series.
 */
export function compute(w: Widget, rows: Row[]): { label: string; value: number }[] {
  const kept = rows.filter((r) => w.filters.every((f) => keep(r, f)));
  const ccys = new Set(
    w.agg === 'count'
      ? []
      : kept.map((r) => r['currency']).filter((c) => typeof c === 'string' && c),
  );
  if (ccys.size > 1) {
    const out: { label: string; value: number }[] = [];
    for (const c of [...ccys].sort() as string[]) {
      const part = compute(
        { ...w, filters: [...w.filters, { field: 'currency', op: 'eq', value: c }] },
        kept,
      );
      out.push(
        ...part.map((x) => ({
          label: w.kind === 'kpi' || !w.groupBy ? c : `${x.label} · ${c}`,
          value: x.value,
        })),
      );
    }
    return w.byMonth || w.kind === 'line'
      ? out.sort((a, b) => a.label.localeCompare(b.label))
      : out.sort((a, b) => b.value - a.value).slice(0, w.limit * ccys.size);
  }
  const val = (r: Row) => (w.agg === 'count' ? 1 : Number(r[w.value ?? ''] ?? 0) || 0);
  const fold = (rs: Row[]) => {
    if (w.agg === 'avg') return rs.length ? rs.reduce((s, r) => s + val(r), 0) / rs.length : 0;
    return rs.reduce((s, r) => s + val(r), 0);
  };
  if (w.kind === 'kpi' || !w.groupBy) return [{ label: w.title, value: fold(kept) }];
  const groups = new Map<string, Row[]>();
  for (const r of kept) {
    const raw = r[w.groupBy];
    const k =
      raw === null || raw === undefined || raw === ''
        ? '—'
        : w.byMonth
          ? String(raw).slice(0, 7)
          : String(raw);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const series = [...groups].map(([label, rs]) => ({ label, value: fold(rs) }));
  if (w.byMonth || w.kind === 'line')
    return series.sort((a, b) => a.label.localeCompare(b.label)).slice(-w.limit);
  return series.sort((a, b) => b.value - a.value).slice(0, w.limit);
}

const PALETTE = [
  '#6366f1',
  '#22c55e',
  '#f59e0b',
  '#ef4444',
  '#06b6d4',
  '#a855f7',
  '#84cc16',
  '#f97316',
];
const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: n < 100 ? 2 : 0 });

type Pick = ((key: string, label: string) => void) | undefined;
type Datum = { label: string; value: number; key?: string };

function Bars({ data, onPick }: { data: Datum[]; onPick?: Pick }) {
  const max = Math.max(...data.map((d) => d.value), 1);
  return (
    <div className="flex flex-col gap-1.5">
      {data.map((d, i) => (
        <div
          key={d.label}
          className={`flex items-center gap-2 rounded text-xs ${onPick ? 'cursor-pointer hover:bg-hover' : ''}`}
          onClick={() => onPick?.(d.key ?? d.label, d.label)}
        >
          <span className="w-28 shrink-0 truncate text-muted" title={d.label}>
            {d.label}
          </span>
          <div className="h-4 flex-1 rounded bg-hover">
            <div
              className="h-4 rounded"
              style={{
                width: `${(d.value / max) * 100}%`,
                background: PALETTE[i % PALETTE.length],
              }}
            />
          </div>
          <span className="w-20 shrink-0 text-end tabular-nums">{fmt(d.value)}</span>
        </div>
      ))}
    </div>
  );
}

function Line({ data, onPick }: { data: Datum[]; onPick?: Pick }) {
  const w = 360;
  const h = 140;
  const max = Math.max(...data.map((d) => d.value), 1);
  const pts = data.map(
    (d, i) =>
      [
        data.length > 1 ? (i / (data.length - 1)) * (w - 20) + 10 : w / 2,
        h - 20 - (d.value / max) * (h - 40),
      ] as const,
  );
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-36 w-full" style={{ direction: 'ltr' }}>
      <polyline
        fill="none"
        stroke={PALETTE[0]}
        strokeWidth="2"
        points={pts.map((p) => p.join(',')).join(' ')}
      />
      {pts.map(([x, y], i) => (
        <g key={i}>
          <circle
            cx={x}
            cy={y}
            r="4"
            fill={PALETTE[0]}
            className={onPick ? 'cursor-pointer' : ''}
            onClick={() => {
              const d = data[i];
              if (d) onPick?.(d.key ?? d.label, d.label);
            }}
          />
          <text x={x} y={h - 4} fontSize="9" textAnchor="middle" fill="currentColor" opacity="0.6">
            {data[i]?.label}
          </text>
          <text x={x} y={y - 6} fontSize="9" textAnchor="middle" fill="currentColor">
            {fmt(data[i]?.value ?? 0)}
          </text>
        </g>
      ))}
    </svg>
  );
}

function Pie({ data, onPick }: { data: Datum[]; onPick?: Pick }) {
  const total = data.reduce((s, d) => s + d.value, 0) || 1;
  let acc = 0;
  const arcs = data.map((d, i) => {
    const a0 = (acc / total) * Math.PI * 2;
    acc += d.value;
    const a1 = (acc / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (a: number, r: number) => `${50 + r * Math.sin(a)},${50 - r * Math.cos(a)}`;
    return {
      d: `M ${p(a0, 45)} A 45 45 0 ${large} 1 ${p(a1, 45)} L ${p(a1, 25)} A 25 25 0 ${large} 0 ${p(a0, 25)} Z`,
      color: PALETTE[i % PALETTE.length] as string,
      ...d,
    };
  });
  return (
    <div className="flex items-center gap-4">
      <svg viewBox="0 0 100 100" className="h-32 w-32 shrink-0">
        {arcs.length === 1 ? (
          <circle cx="50" cy="50" r="35" fill="none" stroke={arcs[0]?.color} strokeWidth="20" />
        ) : (
          arcs.map((a) => (
            <path
              key={a.label}
              d={a.d}
              fill={a.color}
              className={onPick ? 'cursor-pointer hover:opacity-80' : ''}
              onClick={() => onPick?.(a.key ?? a.label, a.label)}
            />
          ))
        )}
      </svg>
      <ul className="flex flex-col gap-1 text-xs">
        {arcs.map((a) => (
          <li
            key={a.label}
            className={`flex items-center gap-1.5 ${onPick ? 'cursor-pointer hover:underline' : ''}`}
            onClick={() => onPick?.(a.key ?? a.label, a.label)}
          >
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: a.color }} />
            <span className="text-muted">{a.label}</span>
            <span className="tabular-nums">{fmt(a.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WidgetCard({
  w,
  sources,
  ui,
  onRemove,
}: {
  w: Widget;
  sources: Source[];
  ui: ReturnType<typeof useUiModules>['data'];
  onRemove: () => void;
}) {
  const { t, i18n } = useTranslation();
  const drill = useDrill();
  const s = sources.find((x) => x.name === w.source);
  const rows = useQuery({
    queryKey: ['entity', w.source, 'all'],
    queryFn: () => read<Row[]>(s?.listPath ?? `/v1/f/${w.source}`, { all: '1' }),
    enabled: Boolean(s),
  });
  const field = s?.fields.find((f) => f.key === w.groupBy) as SField | undefined;
  const data = useMemo(() => compute(w, rows.data ?? []), [w, rows.data]);
  return (
    <div
      className={`flex flex-col gap-2 rounded-lg border border-line bg-panel p-3 ${w.kind === 'line' || w.kind === 'table' ? 'md:col-span-2' : ''}`}
    >
      <div className="flex items-center justify-between">
        <div>
          <div className="text-[13px] font-medium">{w.title}</div>
          <div className="text-[11px] text-subtle">
            {s ? loc(s.plural, i18n.language) : w.source}
          </div>
        </div>
        <button
          type="button"
          aria-label={t('dash.remove')}
          onClick={onRemove}
          className="text-subtle hover:text-danger"
        >
          <Trash2 size={13} />
        </button>
      </div>
      <RefLabels fields={field ? [field] : []} ui={ui}>
        {(labels) => {
          const pick: Pick = (key, label) =>
            drill({
              kind: 'rows',
              source: w.source,
              title: `${w.title} · ${label}`,
              ids: rowsFor(w, rows.data ?? [], key)
                .map((r) => r.id)
                .slice(0, 1000),
            });
          const named = data.map((d) => ({
            ...d,
            key: d.label,
            label:
              field?.type === 'ref'
                ? (labels.get(d.label) ?? d.label)
                : field?.type === 'status'
                  ? loc(
                      field.options?.find((o) => o.value === d.label)?.label ?? {
                        he: d.label,
                        en: d.label,
                      },
                      i18n.language,
                    )
                  : d.label,
          }));
          if (rows.isLoading) return <div className="text-xs text-muted">…</div>;
          if (w.kind === 'kpi')
            return (
              <button
                type="button"
                title={t('dash.drill')}
                className="w-fit text-3xl font-semibold tabular-nums hover:text-brand"
                onClick={() => pick(named[0]?.key ?? w.title, w.title)}
              >
                {fmt(named[0]?.value ?? 0)}
              </button>
            );
          if (!named.length) return <div className="text-xs text-muted">{t('dash.noData')}</div>;
          if (w.kind === 'bar') return <Bars data={named} onPick={pick} />;
          if (w.kind === 'line') return <Line data={named} onPick={pick} />;
          if (w.kind === 'pie') return <Pie data={named} onPick={pick} />;
          return (
            <table className="w-full text-xs">
              <tbody>
                {named.map((d) => (
                  <tr
                    key={d.label}
                    className="cursor-pointer border-b border-line hover:bg-hover"
                    onClick={() => pick(d.key, d.label)}
                  >
                    <td className="py-1">{d.label}</td>
                    <td className="py-1 text-end tabular-nums">{fmt(d.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          );
        }}
      </RefLabels>
    </div>
  );
}

function ManualBuilder({ sources, onAdd }: { sources: Source[]; onAdd: (w: Widget) => void }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [w, setW] = useState<Widget>({
    id: '',
    title: '',
    kind: 'bar',
    source: sources[0]?.name ?? '',
    agg: 'count',
    filters: [],
    limit: 10,
  });
  const s = sources.find((x) => x.name === w.source);
  const nums = (s?.fields ?? []).filter((f) => f.type === 'number' || f.type === 'money');
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3 text-[13px]">
      <input
        className={`${input} w-48`}
        placeholder={t('dash.widgetTitle')}
        value={w.title}
        onChange={(e) => setW({ ...w, title: e.target.value })}
      />
      <select
        className={input}
        value={w.source}
        onChange={(e) =>
          setW({ ...w, source: e.target.value, groupBy: undefined, value: undefined })
        }
      >
        {sources.map((x) => (
          <option key={x.name} value={x.name}>
            {loc(x.plural, lang)}
          </option>
        ))}
      </select>
      <select
        className={input}
        value={w.kind}
        onChange={(e) => setW({ ...w, kind: e.target.value as Widget['kind'] })}
      >
        {(['bar', 'line', 'pie', 'kpi', 'table'] as const).map((k) => (
          <option key={k} value={k}>
            {t(`dash.k.${k}` as 'dash.k.bar')}
          </option>
        ))}
      </select>
      {w.kind !== 'kpi' && (
        <select
          className={input}
          value={w.groupBy ?? ''}
          onChange={(e) => {
            const f = s?.fields.find((x) => x.key === e.target.value);
            setW({ ...w, groupBy: e.target.value || undefined, byMonth: f?.type === 'date' });
          }}
        >
          <option value="">{t('dash.groupBy')}</option>
          {(s?.fields ?? []).map((f) => (
            <option key={f.key} value={f.key}>
              {loc(f.label, lang)}
            </option>
          ))}
        </select>
      )}
      <select
        className={input}
        value={w.agg}
        onChange={(e) => setW({ ...w, agg: e.target.value as Widget['agg'] })}
      >
        <option value="count">{t('dash.count')}</option>
        <option value="sum">{t('dash.sum')}</option>
        <option value="avg">{t('dash.avg')}</option>
      </select>
      {w.agg !== 'count' && (
        <select
          className={input}
          value={w.value ?? ''}
          onChange={(e) => setW({ ...w, value: e.target.value || undefined })}
        >
          <option value="">{t('dash.value')}</option>
          {nums.map((f) => (
            <option key={f.key} value={f.key}>
              {loc(f.label, lang)}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className={button}
        disabled={!w.title || (w.kind !== 'kpi' && !w.groupBy) || (w.agg !== 'count' && !w.value)}
        onClick={() => onAdd({ ...w, id: uid() })}
      >
        {t('dash.add')}
      </button>
    </div>
  );
}

export function DashboardsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const saved = useQuery({
    queryKey: ['dashboards'],
    queryFn: () => read<Dashboard[]>('/v1/dash/dashboards'),
  });
  const [current, setCurrent] = useState<Dashboard | null>(null);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  useEffect(() => {
    if (current || !saved.data) return;
    setCurrent(saved.data[0] ?? { id: '', name: t('dash.main'), widgets: starter(t) });
  }, [saved.data, current, t]);
  if (!current) return <div className="px-8 py-7 text-[13px] text-muted">…</div>;
  const setWidgets = (widgets: Widget[]) => setCurrent({ ...current, widgets });
  const save = async () => {
    setMsg(null);
    try {
      const r = await command<{ id: string }>('dash.save', {
        ...(current.id ? { id: current.id } : {}),
        name: current.name,
        widgets: current.widgets,
      });
      setCurrent({ ...current, id: r.id });
      setMsg(t('dash.saved'));
      void qc.invalidateQueries({ queryKey: ['dashboards'] });
    } catch (err) {
      setMsg((err as Error).message);
    }
  };
  const ask = async () => {
    if (!question.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const who = await loadIdentity();
      const r = await call<{ ok: boolean; widget?: Omit<Widget, 'id'>; reason?: string }>(
        '/v1/ai/widget',
        {
          method: 'POST',
          body: JSON.stringify({ companyId: who.companyId, prompt: question }),
        },
      );
      if (r.ok && r.widget) {
        setWidgets([{ ...r.widget, id: uid() } as Widget, ...current.widgets]);
        setQuestion('');
      } else setMsg(r.reason ?? t('dash.noFit'));
    } catch (err) {
      const e = err as Error & { body?: { error?: string } };
      setMsg(e.body?.error === 'ai_unavailable' ? t('dash.needAi') : e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <BarChart3 size={18} className="text-muted" />
        <input
          className="bg-transparent text-lg font-semibold tracking-tight outline-none"
          value={current.name}
          onChange={(e) => setCurrent({ ...current, name: e.target.value })}
        />
        <select
          className={`${input} ms-auto`}
          value={current.id}
          onChange={(e) => {
            const d = saved.data?.find((x) => x.id === e.target.value);
            setCurrent(d ?? { id: '', name: t('dash.new'), widgets: [] });
          }}
        >
          {(saved.data ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
          <option value="">+ {t('dash.new')}</option>
        </select>
        <button type="button" className={button} onClick={() => void save()}>
          {t('dash.save')}
        </button>
      </div>
      <form
        className="mb-3 flex items-center gap-2 rounded-xl border border-line bg-panel p-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <Sparkles size={16} className="ms-1 text-muted" />
        <input
          className="flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle"
          placeholder={t('dash.askPlaceholder')}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button type="submit" className={button} disabled={busy || !question.trim()}>
          {busy ? '…' : t('dash.ask')}
        </button>
        <button
          type="button"
          className="flex items-center gap-1 px-2 text-xs text-muted hover:text-fg"
          onClick={() => setManual((v) => !v)}
        >
          <Plus size={13} /> {t('dash.manual')}
        </button>
      </form>
      {manual && (
        <div className="mb-3">
          <ManualBuilder
            sources={sources}
            onAdd={(w) => {
              setWidgets([w, ...current.widgets]);
              setManual(false);
            }}
          />
        </div>
      )}
      {msg && <div className="mb-3 text-[13px] text-muted">{msg}</div>}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {current.widgets.map((w) => (
          <WidgetCard
            key={w.id}
            w={w}
            sources={sources}
            ui={ui.data}
            onRemove={() => setWidgets(current.widgets.filter((x) => x.id !== w.id))}
          />
        ))}
      </div>
      {!current.widgets.length && <div className="text-[13px] text-muted">{t('dash.empty')}</div>}
    </div>
  );
}
