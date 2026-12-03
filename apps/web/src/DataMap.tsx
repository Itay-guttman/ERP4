import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { KeyRound, Link2, Maximize2, Minus, Plus, Search } from 'lucide-react';
import { api } from './api.ts';
import { quickTablePlan } from './Builders.tsx';
import { useDrill } from './drill-context.ts';
import { loc, useUiModules } from './ModulePages.tsx';
import { useSources, type Source } from './Screen.tsx';
import { useStudioSources } from './Tables.tsx';
import { button, input } from './ui.tsx';

/**
 * The data map (like Qlik's data model viewer): every table as a card, every link between tables
 * (a reference field: child → parent) as a line. Live: it reads the same screens the ERP runs on.
 * Drag cards, pan the canvas, zoom; click a table to light up its links, double-click to open
 * it. New tables (and sub-tables under your own tables) are added from here.
 */

const W = 210;
const HEAD = 38;
const ROW = 22;
const MAX_ROWS = 8;
const GROUPS: { key: string; prefixes: string[]; color: string }[] = [
  { key: 'sales', prefixes: ['ar', 'sales'], color: '#0ea5e9' },
  { key: 'purchasing', prefixes: ['ap', 'purch', 'imp'], color: '#f59e0b' },
  { key: 'inventory', prefixes: ['inv', 'mfg'], color: '#22c55e' },
  { key: 'finance', prefixes: ['ledger', 'fa', 'bank'], color: '#6366f1' },
  { key: 'contracts', prefixes: ['sub'], color: '#ec4899' },
  { key: 'crm', prefixes: ['crm', 'hr', 'proj'], color: '#14b8a6' },
  { key: 'custom', prefixes: ['studio'], color: '#a855f7' },
];
const groupOf = (name: string) => {
  const p = name.split('.')[0] ?? '';
  return GROUPS.find((g) => g.prefixes.includes(p)) ?? GROUPS[GROUPS.length - 1];
};
const POS_KEY = 'erp4.datamap.pos';
type Pos = Record<string, { x: number; y: number }>;
const loadPos = (): Pos => {
  try {
    return JSON.parse(localStorage.getItem(POS_KEY) ?? '{}') as Pos;
  } catch {
    return {};
  }
};

interface Node {
  s: Source;
  rows: { key: string; label: string; ref?: string; display: boolean }[];
  more: number;
  h: number;
}

export function DataMap() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const drill = useDrill();
  const ui = useUiModules();
  const core = useSources(ui.data);
  const entities = useQuery({ queryKey: ['entities'], queryFn: api.entities });
  const forms = useQuery({ queryKey: ['forms'], queryFn: api.forms });
  const studio = useStudioSources(entities.data, forms.data);
  const sources = useMemo(() => [...core, ...studio], [core, studio]);
  const names = useMemo(() => new Set(sources.map((s) => s.name)), [sources]);

  const nodes = useMemo<Node[]>(
    () =>
      sources.map((s) => {
        const refs = s.fields.filter((f) => f.type === 'ref' && f.ref && names.has(f.ref));
        const disp = s.fields.find((f) => f.key === s.display);
        const others = s.fields.filter((f) => f !== disp && !refs.includes(f) && f.list !== false);
        const list = [
          ...(disp ? [{ key: disp.key, label: loc(disp.label, lang), display: true }] : []),
          ...refs.map((f) => ({
            key: f.key,
            label: loc(f.label, lang),
            ref: f.ref as string,
            display: false,
          })),
          ...others.map((f) => ({ key: f.key, label: loc(f.label, lang), display: false })),
        ];
        const rows = list.slice(0, Math.max(MAX_ROWS, 1 + refs.length));
        const more = s.fields.length - rows.length;
        return { s, rows, more, h: HEAD + rows.length * ROW + (more > 0 ? ROW : 0) + 6 };
      }),
    [sources, names, lang],
  );

  // Initial layout: one column per area, tables stacked; then wherever you dragged them.
  const auto = useMemo<Pos>(() => {
    const out: Pos = {};
    GROUPS.forEach((g, gi) => {
      let y = 40;
      for (const n of nodes.filter((x) => groupOf(x.s.name) === g)) {
        out[n.s.name] = { x: 40 + gi * (W + 70), y };
        y += n.h + 30;
      }
    });
    return out;
  }, [nodes]);
  const [pos, setPos] = useState<Pos>(loadPos);
  const at = (name: string) => pos[name] ?? auto[name] ?? { x: 0, y: 0 };
  useEffect(() => {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(pos));
    } catch {
      /* the layout is a convenience */
    }
  }, [pos]);

  const [view, setView] = useState({ x: 0, y: 0, k: 0.8 });
  const [sel, setSel] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const box = useRef<HTMLDivElement>(null);

  const shown = nodes.filter((n) => !hidden.has(groupOf(n.s.name)?.key ?? ''));
  const shownNames = new Set(shown.map((n) => n.s.name));
  const edges = shown.flatMap((n) =>
    n.rows
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.ref && shownNames.has(r.ref))
      .map(({ r, i }) => ({
        from: n.s.name,
        to: r.ref as string,
        row: i,
        key: `${n.s.name}.${r.key}`,
      })),
  );
  const linked = (name: string) =>
    !sel ||
    name === sel ||
    edges.some((e) => (e.from === sel && e.to === name) || (e.to === sel && e.from === name));
  const match = (n: Node) =>
    q &&
    (loc(n.s.plural, lang).toLowerCase().includes(q.toLowerCase()) ||
      n.s.name.includes(q.toLowerCase()));

  // Pan the canvas by dragging the background; drag a card to move it.
  const drag = useRef<
    | { kind: 'pan'; x: number; y: number; vx: number; vy: number }
    | { kind: 'node'; name: string; x: number; y: number; nx: number; ny: number; moved: boolean }
    | null
  >(null);
  const onDown = (e: React.PointerEvent, name?: string) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (name) {
      const p = at(name);
      drag.current = {
        kind: 'node',
        name,
        x: e.clientX,
        y: e.clientY,
        nx: p.x,
        ny: p.y,
        moved: false,
      };
    } else drag.current = { kind: 'pan', x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
    else {
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      setPos((p) => ({ ...p, [d.name]: { x: d.nx + dx / view.k, y: d.ny + dy / view.k } }));
    }
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.kind === 'node' && !d.moved) setSel((s) => (s === d.name ? null : d.name));
    if (d?.kind === 'pan' && Math.abs(view.x - d.vx) + Math.abs(view.y - d.vy) < 3) setSel(null);
  };
  const zoom = (f: number, cx?: number, cy?: number) =>
    setView((v) => {
      const k = Math.min(2, Math.max(0.25, v.k * f));
      const r = box.current?.getBoundingClientRect();
      const px = cx ?? (r ? r.width / 2 : 0);
      const py = cy ?? (r ? r.height / 2 : 0);
      return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
    });
  const fit = () => {
    const r = box.current?.getBoundingClientRect();
    if (!r || !shown.length) return;
    const xs = shown.map((n) => at(n.s.name).x);
    const ys = shown.map((n) => at(n.s.name).y);
    const x1 = Math.min(...xs);
    const y1 = Math.min(...ys);
    const x2 = Math.max(...xs) + W;
    const y2 = Math.max(...shown.map((n) => at(n.s.name).y + n.h));
    const k = Math.min(
      1.2,
      Math.max(0.25, Math.min(r.width / (x2 - x1 + 80), r.height / (y2 - y1 + 80))),
    );
    setView({ k, x: 40 - x1 * k, y: 40 - y1 * k });
  };
  useEffect(() => {
    if (nodes.length) fit();
    // Fit once when the tables arrive.
  }, [nodes.length > 0]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoom(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  /** New table (or a sub-table under one of your own tables), from just a name. */
  const addTable = async (parent?: Source) => {
    const name = window.prompt(parent ? t('map.childName') : t('map.tableName'));
    if (!name?.trim()) return;
    setBusy(true);
    setMsg('');
    const parentEntity = parent?.name.startsWith('studio.') ? parent.name.slice(7) : undefined;
    const parentForm = parentEntity
      ? forms.data?.find((f) => f.entity === parentEntity)?.key
      : undefined;
    const plan = quickTablePlan(
      name.trim(),
      parentEntity && parentForm ? { entity: parentEntity, form: parentForm } : undefined,
    );
    const { entity: _e, ...body } = plan;
    void _e;
    const r = await api.buildByClick(plan.title, body);
    setBusy(false);
    if (!r.ok) {
      setMsg(r.issues.join('; '));
      return;
    }
    await qc.invalidateQueries({ queryKey: ['entities'] });
    await qc.invalidateQueries({ queryKey: ['forms'] });
    setMsg(t('map.added', { name: name.trim() }));
    setSel(`studio.${plan.entity}`);
  };

  const selected = sources.find((s) => s.name === sel);
  const anchor = (name: string, row: number | null, side: 'l' | 'r') => {
    const p = at(name);
    return {
      x: side === 'l' ? p.x : p.x + W,
      y: row === null ? p.y + HEAD / 2 : p.y + HEAD + row * ROW + ROW / 2,
    };
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-3">
        <h1 className="me-2 text-lg font-semibold tracking-tight">{t('nav.datamap')}</h1>
        <div className="relative">
          <Search size={13} className="absolute start-2 top-2.5 text-subtle" />
          <input
            className={`${input} w-48 ps-7`}
            placeholder={t('map.search')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-1">
          {GROUPS.map((g) => (
            <button
              key={g.key}
              type="button"
              onClick={() =>
                setHidden((h) => {
                  const n = new Set(h);
                  if (n.has(g.key)) n.delete(g.key);
                  else n.add(g.key);
                  return n;
                })
              }
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] ${hidden.has(g.key) ? 'border-line text-subtle line-through' : 'border-line text-fg'}`}
            >
              <span className="h-2 w-2 rounded-full" style={{ background: g.color }} />
              {t(`map.g.${g.key}` as never)}
            </button>
          ))}
        </div>
        <div className="ms-auto flex items-center gap-2">
          {msg && <span className="text-[12px] text-muted">{msg}</span>}
          {selected?.name.startsWith('studio.') && (
            <button
              type="button"
              disabled={busy}
              className="h-8 rounded-md border border-line px-3 text-[13px] hover:bg-hover"
              onClick={() => void addTable(selected)}
            >
              + {t('map.addChild', { name: loc(selected.label, lang) })}
            </button>
          )}
          <button type="button" className={button} disabled={busy} onClick={() => void addTable()}>
            + {t('map.newTable')}
          </button>
        </div>
      </div>
      <div
        ref={box}
        dir="ltr"
        className="dot-grid-soft relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden active:cursor-grabbing"
        onPointerDown={(e) => onDown(e)}
        onPointerMove={onMove}
        onPointerUp={onUp}
      >
        <div
          className="absolute start-0 top-0 origin-top-left"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
        >
          <svg
            className="pointer-events-none absolute start-0 top-0 overflow-visible"
            width="1"
            height="1"
          >
            <defs>
              <marker
                id="dm-arrow"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M0,0 L10,5 L0,10 z" fill="currentColor" />
              </marker>
            </defs>
            {edges.map((e) => {
              const a = at(e.from);
              const b = at(e.to);
              const right = b.x > a.x + W / 2;
              const same = Math.abs(b.x - a.x) < W / 2;
              const p1 = anchor(e.from, e.row, same ? 'r' : right ? 'r' : 'l');
              const p2 = anchor(e.to, null, same ? 'r' : right ? 'l' : 'r');
              const bend = same ? 70 : Math.max(40, Math.abs(p2.x - p1.x) / 2);
              const c1 = p1.x + (same || right ? bend : -bend);
              const c2 = p2.x + (same ? bend : right ? -bend : bend);
              const on = sel !== null && (e.from === sel || e.to === sel);
              const dim = sel !== null && !on;
              return (
                <path
                  key={e.key}
                  d={`M${p1.x},${p1.y} C${c1},${p1.y} ${c2},${p2.y} ${p2.x},${p2.y}`}
                  fill="none"
                  stroke={on ? groupOf(e.to)?.color : 'currentColor'}
                  strokeWidth={on ? 2.2 : 1.2}
                  opacity={dim ? 0.08 : on ? 1 : 0.35}
                  markerEnd="url(#dm-arrow)"
                  className="text-muted"
                />
              );
            })}
          </svg>
          {shown.map((n) => {
            const p = at(n.s.name);
            const g = groupOf(n.s.name);
            const isSel = sel === n.s.name;
            return (
              <div
                key={n.s.name}
                dir={lang === 'he' ? 'rtl' : 'ltr'}
                onPointerDown={(e) => onDown(e, n.s.name)}
                onDoubleClick={() => drill({ kind: 'screen', source: n.s.name })}
                title={t('map.openHint')}
                className={`absolute cursor-pointer select-none overflow-hidden rounded-xl border bg-ink shadow-sm transition-opacity ${isSel ? 'ring-2' : ''} ${match(n) ? 'ring-2 ring-amber-400' : ''}`}
                style={{
                  left: p.x,
                  top: p.y,
                  width: W,
                  opacity: linked(n.s.name) ? 1 : 0.25,
                  borderColor: isSel ? g?.color : undefined,
                  ['--tw-ring-color' as string]: isSel ? `${g?.color}55` : undefined,
                }}
              >
                <div
                  className="flex items-center gap-2 px-3 text-[13px] font-semibold"
                  style={{ height: HEAD, borderTop: `3px solid ${g?.color}` }}
                >
                  <span className="truncate">{loc(n.s.plural, lang)}</span>
                  <span className="ms-auto font-mono text-[10px] font-normal text-subtle" dir="ltr">
                    {n.s.name}
                  </span>
                </div>
                <div className="pb-1.5">
                  {n.rows.map((r) => (
                    <div
                      key={r.key}
                      className="flex items-center gap-1.5 px-3 text-[12px]"
                      style={{ height: ROW }}
                    >
                      {r.display ? (
                        <KeyRound size={11} className="shrink-0 text-amber-500" />
                      ) : r.ref ? (
                        <Link2
                          size={11}
                          className="shrink-0"
                          style={{ color: groupOf(r.ref)?.color }}
                        />
                      ) : (
                        <span className="w-[11px] shrink-0" />
                      )}
                      <span
                        className={`truncate ${r.display ? 'font-medium' : r.ref ? '' : 'text-muted'}`}
                      >
                        {r.label}
                      </span>
                    </div>
                  ))}
                  {n.more > 0 && (
                    <div
                      className="px-3 text-[11px] text-subtle"
                      style={{ height: ROW, lineHeight: `${ROW}px` }}
                    >
                      {t('map.more', { n: n.more })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="absolute bottom-4 start-4 flex flex-col overflow-hidden rounded-lg border border-line bg-panel shadow-sm">
          <button
            type="button"
            className="p-2 hover:bg-hover"
            aria-label="+"
            onClick={() => zoom(1.2)}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="p-2 hover:bg-hover"
            aria-label="-"
            onClick={() => zoom(1 / 1.2)}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="p-2 hover:bg-hover"
            aria-label={t('map.fit')}
            onClick={fit}
          >
            <Maximize2 size={14} />
          </button>
        </div>
        <div className="absolute bottom-4 end-4 rounded-lg border border-line bg-panel/90 px-3 py-2 text-[11px] text-muted">
          <span dir={lang === 'he' ? 'rtl' : 'ltr'}>
            {t('map.legend', { tables: shown.length, links: edges.length })}
          </span>
        </div>
      </div>
    </div>
  );
}
