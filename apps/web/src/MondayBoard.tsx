import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  MessageCircle,
  MessageSquarePlus,
  Plus,
  Search,
  UserRound,
  X,
} from 'lucide-react';
import { command, read } from './finance.ts';
import { STATUS_HEX, StatusChip, StatusPicker, hexOf, type StatusOption } from './status.tsx';

/**
 * A board exactly like monday's: groups of items, each item with monday's four columns (item,
 * owner, status, date) and an updates bubble; sub-items open under their item in their own small
 * table; the item opens in a side panel (updates and activity log). Every cell edits in place.
 */

type Row = Record<string, unknown> & { id: string };
type Localized = { he: string; en: string };
interface Employee {
  id: string;
  name: string;
}
type Labels = Record<string, { he: string; en: string; color?: string }>;

const TASK_STATUS: StatusOption[] = [
  { value: 'todo', label: { he: 'לא התחיל', en: 'Not started' }, color: 'gray' },
  { value: 'in_progress', label: { he: 'בעבודה', en: 'Working on it' }, color: 'orange' },
  { value: 'stuck', label: { he: 'תקוע', en: 'Stuck' }, color: 'red' },
  { value: 'review', label: { he: 'בבדיקה', en: 'In review' }, color: 'purple' },
  { value: 'done', label: { he: 'בוצע', en: 'Done' }, color: 'green' },
];
const SUB_STATUS = TASK_STATUS.filter((o) => o.value !== 'review');
const AVATAR = [
  '#579bfc',
  '#a25ddc',
  '#00c875',
  '#fdab3d',
  '#ff158a',
  '#4eccc6',
  '#df2f4a',
  '#225091',
];

const loc = (l: Localized, lang: string) => (lang === 'he' ? l.he : l.en);
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase();
const avatarColor = (id: string) =>
  AVATAR[[...id].reduce((a, ch) => a + ch.charCodeAt(0), 0) % AVATAR.length] as string;
/** monday's date: "Sep 17" this year, "Sep 17, 2025" otherwise. */
const shortDate = (v: unknown, lang: string) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return '';
  const [y, m, d] = v.slice(0, 10).split('-').map(Number) as [number, number, number];
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString(lang === 'he' ? 'he-IL' : 'en-US', {
    month: 'short',
    day: 'numeric',
    ...(y !== new Date().getFullYear() ? { year: 'numeric' } : {}),
  });
};
const withLabels = (options: StatusOption[], labels: Labels | undefined) =>
  options.map((o) => {
    const own = labels?.[o.value];
    return own ? { ...o, label: { he: own.he, en: own.en }, color: own.color ?? o.color } : o;
  });

export interface BoardGroup {
  id: string;
  name: string;
  color: string;
}

export function MondayBoard({
  projectId,
  groups,
  tasks,
  onRefresh,
  newItemSignal,
  search,
  person,
}: {
  projectId: string;
  groups: BoardGroup[];
  tasks: Row[];
  onRefresh: () => void;
  /** Incremented by the toolbar's "New item": a new item at the top of the first group. */
  newItemSignal: number;
  search: string;
  person: string | null;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const employees = useEmployees();
  // The project's sub-items and update counts in one read (not the whole company's).
  const board = useQuery({
    queryKey: ['entity', 'proj.board', projectId],
    queryFn: () =>
      read<{ subitems: Row[]; updates: Record<string, number> }>('/v1/proj/board-children', {
        projectId,
      }),
  });
  const views = useQuery({
    queryKey: ['ui-views'],
    queryFn: () => read<{ view: string; labels?: Record<string, Labels> }[]>('/v1/ui/views'),
  });
  const taskStatus = withLabels(
    TASK_STATUS,
    views.data?.find((v) => v.view === 'proj.task')?.labels?.['status'],
  );
  const subStatus = withLabels(
    SUB_STATUS,
    views.data?.find((v) => v.view === 'proj.subtask')?.labels?.['status'],
  );
  const people = employees.data ?? [];
  const byTask = useMemo(() => {
    const m = new Map<string, Row[]>();
    for (const x of board.data?.subitems ?? []) {
      const k = String(x['task_id'] ?? '');
      m.set(k, [...(m.get(k) ?? []), x]);
    }
    return m;
  }, [board.data]);
  const updateCount = useMemo(
    () => new Map(Object.entries(board.data?.updates ?? {})),
    [board.data],
  );
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [closedGroups, setClosedGroups] = useState<Set<string>>(new Set());
  const [panel, setPanel] = useState<{ row: Row; tab: 'updates' | 'activity' } | null>(null);
  const [err, setErr] = useState('');
  const refreshAll = () => {
    onRefresh();
    void qc.invalidateQueries({ queryKey: ['entity', 'proj.board'] });
    void qc.invalidateQueries({ queryKey: ['activity'] });
  };
  const save = async (
    entity: 'proj.task' | 'proj.subtask',
    id: string,
    patch: Record<string, unknown>,
  ) => {
    setErr('');
    try {
      await command(`${entity}.update`, { id, ...patch });
      refreshAll();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const create = async (entity: 'proj.task' | 'proj.subtask', values: Record<string, unknown>) => {
    setErr('');
    try {
      await command(`${entity}.create`, values);
      refreshAll();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  // The toolbar's "New item": monday adds "New item" at the top of the first group.
  const first = useRef(newItemSignal);
  useEffect(() => {
    if (newItemSignal === first.current || !groups[0]) return;
    first.current = newItemSignal;
    void create('proj.task', {
      title: t('mb.newItem'),
      project_id: projectId,
      group_id: groups[0].id || null,
    });
  }, [newItemSignal]);

  const visible = (r: Row) =>
    (!search ||
      String(r['title'] ?? '')
        .toLowerCase()
        .includes(search.toLowerCase())) &&
    (!person || r['assignee_id'] === person);
  const toggle = (set: Set<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };
  const Side = lang === 'he' ? ChevronLeft : ChevronRight;

  return (
    <div className="grid gap-8">
      {err && <div className="text-[12px] text-danger">{err}</div>}
      {groups.map((g) => {
        const color = STATUS_HEX[g.color] ?? STATUS_HEX['blue'] ?? '#579bfc';
        const items = tasks.filter((x) => String(x['group_id'] ?? '') === g.id && visible(x));
        const subCount = items.reduce((n, x) => n + (byTask.get(x.id)?.length ?? 0), 0);
        const collapsed = closedGroups.has(g.id);
        return (
          <section key={g.id}>
            <button
              type="button"
              onClick={() => setClosedGroups((s) => toggle(s, g.id))}
              className="mb-2 flex items-center gap-2"
            >
              {collapsed ? (
                <Side size={18} style={{ color }} />
              ) : (
                <ChevronDown size={18} style={{ color }} />
              )}
              <span className="text-[17px] font-semibold" style={{ color }}>
                {g.name}
              </span>
              <span className="text-[13px] text-muted">
                {subCount
                  ? t('mb.countSubs', { n: items.length, s: subCount })
                  : t('mb.count', { n: items.length })}
              </span>
            </button>
            {!collapsed && (
              <div className="overflow-x-auto">
                <table
                  className="min-w-full border-separate border-spacing-0 text-[13.5px]"
                  style={{ borderInlineStart: `6px solid ${color}`, borderRadius: 6 }}
                >
                  <thead>
                    <tr className="text-muted">
                      <th className="w-9 border-y border-e border-line" />
                      <th className="min-w-72 border-y border-e border-line px-3 py-2 text-center font-normal">
                        {t('mb.item')}
                      </th>
                      <th className="w-12 border-y border-e border-line" />
                      <th className="w-24 border-y border-e border-line px-2 py-2 text-center font-normal">
                        {t('mb.owner')}
                      </th>
                      <th className="w-36 border-y border-e border-line px-2 py-2 text-center font-normal">
                        {t('mb.status')}
                      </th>
                      <th className="w-36 border-y border-e border-line px-2 py-2 text-center font-normal">
                        {t('mb.date')}
                      </th>
                      <th className="border-y border-line" />
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((r) => {
                      const children = byTask.get(r.id) ?? [];
                      const isOpen = open.has(r.id);
                      return (
                        <Fragment key={r.id}>
                          <tr className="group hover:bg-hover">
                            <td className="border-b border-e border-line text-center">
                              <input
                                type="checkbox"
                                aria-label={t('mb.select')}
                                className="accent-brand"
                              />
                            </td>
                            <td className="border-b border-e border-line px-2 py-1.5">
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  aria-label={t('mb.subitems')}
                                  onClick={() => setOpen((s) => toggle(s, r.id))}
                                  className={`shrink-0 text-muted hover:text-fg ${children.length || isOpen ? '' : 'opacity-0 group-hover:opacity-100'}`}
                                >
                                  {isOpen ? <ChevronDown size={15} /> : <Side size={15} />}
                                </button>
                                <EditableText
                                  value={String(r['title'] ?? '')}
                                  onSave={(v) => void save('proj.task', r.id, { title: v })}
                                />
                                {children.length > 0 && (
                                  <span className="rounded bg-secondary px-1.5 text-[11px] text-muted">
                                    {children.length}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  aria-label={t('mb.openItem')}
                                  title={t('mb.openItem')}
                                  onClick={() => setPanel({ row: r, tab: 'updates' })}
                                  className="ms-auto shrink-0 text-muted opacity-0 hover:text-fg group-hover:opacity-100"
                                >
                                  <Maximize2 size={14} />
                                </button>
                              </div>
                            </td>
                            <td className="border-b border-e border-line text-center">
                              <UpdatesBubble
                                n={updateCount.get(r.id) ?? 0}
                                onClick={() => setPanel({ row: r, tab: 'updates' })}
                              />
                            </td>
                            <td className="border-b border-e border-line text-center">
                              <OwnerCell
                                value={(r['assignee_id'] as string | null) ?? null}
                                people={people}
                                onPick={(id) => void save('proj.task', r.id, { assignee_id: id })}
                              />
                            </td>
                            <StatusCell
                              value={r['status']}
                              options={taskStatus}
                              lang={lang}
                              onPick={(v) => void save('proj.task', r.id, { status: v })}
                            />
                            <DateCell
                              value={r['due_date']}
                              lang={lang}
                              onPick={(v) => void save('proj.task', r.id, { due_date: v })}
                            />
                            <td className="border-b border-line" />
                          </tr>
                          {isOpen && (
                            <tr>
                              <td colSpan={7} className="border-b border-line py-2 ps-9 pe-2">
                                <SubItems
                                  rows={children}
                                  people={people}
                                  options={subStatus}
                                  lang={lang}
                                  onSave={(id, patch) => void save('proj.subtask', id, patch)}
                                  onAdd={(title) =>
                                    void create('proj.subtask', { title, task_id: r.id })
                                  }
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    <tr>
                      <td className="border-b border-e border-line" />
                      <td colSpan={6} className="border-b border-line px-2 py-1">
                        <AddRow
                          placeholder={t('mb.addItem')}
                          onAdd={(title) =>
                            void create('proj.task', {
                              title,
                              project_id: projectId,
                              group_id: g.id,
                            })
                          }
                        />
                      </td>
                    </tr>
                    {/* monday's summary: how the group's statuses split. */}
                    <tr>
                      <td colSpan={4} />
                      <td className="px-1 py-1.5">
                        <StatusBar rows={items} options={taskStatus} />
                      </td>
                      <td colSpan={2} />
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
      {panel && (
        <ItemPanel
          key={panel.row.id}
          row={tasks.find((x) => x.id === panel.row.id) ?? panel.row}
          people={people}
          statuses={taskStatus}
          tab={panel.tab}
          onTab={(tab) => setPanel((p) => (p ? { ...p, tab } : p))}
          onClose={() => setPanel(null)}
          onPosted={refreshAll}
        />
      )}
    </div>
  );
}

function EditableText({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  if (!edit)
    return (
      <button
        type="button"
        onClick={() => setEdit(true)}
        className="min-w-0 truncate rounded px-1 text-start hover:outline hover:outline-1 hover:outline-line"
      >
        {value}
      </button>
    );
  const done = () => {
    setEdit(false);
    if (v.trim() && v.trim() !== value) onSave(v.trim());
    else setV(value);
  };
  return (
    <input
      autoFocus
      className="min-w-0 flex-1 rounded border border-brand bg-bg px-1 outline-none"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done();
        if (e.key === 'Escape') {
          setV(value);
          setEdit(false);
        }
      }}
    />
  );
}

function UpdatesBubble({ n, onClick }: { n: number; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-label={t('mb.updates')}
      title={t('mb.writeUpdate')}
      onClick={onClick}
      className={`relative inline-grid place-items-center ${n ? 'text-brand' : 'text-muted hover:text-fg'}`}
    >
      {n ? <MessageCircle size={18} /> : <MessageSquarePlus size={18} />}
      {n > 0 && (
        <span className="absolute -end-2 -bottom-1 rounded-full bg-brand px-1 text-[9px] leading-[13px] text-white">
          {n}
        </span>
      )}
    </button>
  );
}

function Avatar({ person, size = 26 }: { person: Employee | undefined; size?: number }) {
  if (!person)
    return (
      <span
        className="inline-grid place-items-center rounded-full border border-muted/60 text-muted"
        style={{ width: size, height: size }}
      >
        <UserRound size={size * 0.6} />
      </span>
    );
  return (
    <span
      title={person.name}
      className="inline-grid place-items-center rounded-full text-[11px] font-semibold text-white"
      style={{ width: size, height: size, background: avatarColor(person.id) }}
    >
      {initials(person.name)}
    </span>
  );
}

/** A popover anchored under a cell, closing on outside click or Escape. */
function Pop({
  anchor,
  width,
  onClose,
  children,
}: {
  anchor: DOMRect;
  width: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', out);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', out);
      document.removeEventListener('keydown', esc);
    };
  }, [onClose]);
  const left = Math.max(
    8,
    Math.min(window.innerWidth - width - 8, anchor.left + anchor.width / 2 - width / 2),
  );
  return createPortal(
    <div
      ref={box}
      className="fixed z-50 rounded-xl border border-line bg-panel p-2 text-[13px] text-fg shadow-2xl"
      style={{ top: Math.min(window.innerHeight - 60, anchor.bottom + 4), left, width }}
    >
      {children}
    </div>,
    document.body,
  );
}

function OwnerCell({
  value,
  people,
  onPick,
}: {
  value: string | null;
  people: Employee[];
  onPick: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [at, setAt] = useState<DOMRect | null>(null);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const current = people.find((p) => p.id === value);
  const shown = people.filter((p) => p.name.toLowerCase().includes(q.toLowerCase())).slice(0, 30);
  return (
    <>
      <button
        type="button"
        aria-label={t('mb.owner')}
        onClick={(e) => setAt((e.currentTarget as HTMLElement).getBoundingClientRect())}
        className="inline-grid w-full place-items-center py-1"
      >
        <Avatar person={current} />
      </button>
      {at && (
        <Pop anchor={at} width={260} onClose={() => setAt(null)}>
          {current && (
            <div className="mb-2 flex items-center gap-2 rounded-md bg-secondary px-2 py-1">
              <Avatar person={current} size={22} />
              <span className="min-w-0 flex-1 truncate">{current.name}</span>
              <button
                type="button"
                aria-label={t('mb.remove')}
                className="text-muted hover:text-danger"
                onClick={() => {
                  onPick(null);
                  setAt(null);
                }}
              >
                <X size={13} />
              </button>
            </div>
          )}
          <input
            autoFocus
            className="mb-2 h-8 w-full rounded-md border border-line bg-bg px-2 outline-none focus:border-brand"
            placeholder={t('mb.searchPeople')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="px-1 pb-1 text-[11px] text-muted">{t('mb.suggested')}</div>
          <div className="max-h-60 overflow-auto">
            {shown.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  onPick(p.id);
                  setAt(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-hover"
              >
                <Avatar person={p} size={24} />
                <span className="truncate">{p.name}</span>
              </button>
            ))}
            {!shown.length && !q.trim() && (
              <div className="px-2 py-2 text-muted">{t('mb.noPeople')}</div>
            )}
          </div>
          {/* Like monday's invite: a new person by name, assigned at once. */}
          {q.trim() && !people.some((p) => p.name.toLowerCase() === q.trim().toLowerCase()) && (
            <button
              type="button"
              className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-line px-2 pt-2 pb-1 text-start text-brand hover:bg-hover"
              onClick={() =>
                void command<{ id: string }>('hr.employee.create', { full_name: q.trim() })
                  .then((r) => {
                    void qc.invalidateQueries({ queryKey: ['entity', 'hr.employee'] });
                    onPick(r.id);
                    setAt(null);
                    setQ('');
                  })
                  .catch((e: Error) => setErr(e.message))
              }
            >
              <Plus size={14} /> {t('mb.addPerson', { name: q.trim() })}
            </button>
          )}
          {err && <div className="px-2 pt-1 text-[11px] text-danger">{err}</div>}
        </Pop>
      )}
    </>
  );
}

function StatusCell({
  value,
  options,
  lang,
  onPick,
}: {
  value: unknown;
  options: StatusOption[];
  lang: string;
  onPick: (v: string | null) => void;
}) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const o = options.find((x) => x.value === value);
  return (
    <td
      className="cursor-pointer border-b border-e border-line p-0"
      onClick={(e) => setAt((e.currentTarget as HTMLElement).getBoundingClientRect())}
    >
      <StatusChip
        label={o ? loc(o.label, lang) : ''}
        hex={o ? (hexOf(o, o.value) as string) : '#797e93'}
        style="fill"
      />
      {at && (
        <StatusPicker
          anchor={at}
          options={options}
          value={value}
          lang={lang}
          onPick={(v) => {
            setAt(null);
            if (v !== (value ?? null)) onPick(v);
          }}
          onClose={() => setAt(null)}
        />
      )}
    </td>
  );
}

function DateCell({
  value,
  lang,
  onPick,
}: {
  value: unknown;
  lang: string;
  onPick: (v: string | null) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <td className="relative border-b border-e border-line px-2 text-center">
      <button
        type="button"
        className="w-full py-1.5 hover:text-brand"
        onClick={() => {
          const el = ref.current;
          if (!el) return;
          try {
            el.showPicker();
          } catch {
            // No picker API (older Safari): show the date field itself.
            el.classList.remove('opacity-0', 'pointer-events-none');
            el.focus();
          }
        }}
      >
        {shortDate(value, lang) || <span className="text-subtle">—</span>}
      </button>
      <input
        ref={ref}
        type="date"
        tabIndex={-1}
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-0"
        value={typeof value === 'string' ? value.slice(0, 10) : ''}
        onChange={(e) => onPick(e.target.value || null)}
      />
      {typeof value === 'string' && value && (
        <button
          type="button"
          aria-label="×"
          className="absolute end-1 top-1/2 hidden -translate-y-1/2 text-subtle hover:text-danger group-hover:block"
          onClick={() => onPick(null)}
        >
          <X size={12} />
        </button>
      )}
    </td>
  );
}

function AddRow({ placeholder, onAdd }: { placeholder: string; onAdd: (title: string) => void }) {
  const [v, setV] = useState('');
  return (
    <input
      className="h-7 w-full rounded bg-transparent px-1 text-[13px] outline-none placeholder:text-muted focus:border focus:border-brand"
      placeholder={`+ ${placeholder}`}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && v.trim()) {
          onAdd(v.trim());
          setV('');
        }
        if (e.key === 'Escape') setV('');
      }}
    />
  );
}

function StatusBar({ rows, options }: { rows: Row[]; options: StatusOption[] }) {
  if (!rows.length) return <div className="h-6 rounded bg-secondary" />;
  const counts = new Map<string, number>();
  for (const r of rows)
    counts.set(String(r['status'] ?? ''), (counts.get(String(r['status'] ?? '')) ?? 0) + 1);
  return (
    <div className="flex h-6 overflow-hidden rounded">
      {[...counts.entries()].map(([v, n]) => {
        const o = options.find((x) => x.value === v);
        return (
          <div
            key={v}
            title={`${n}`}
            style={{
              width: `${(n / rows.length) * 100}%`,
              background: o ? (hexOf(o, v) as string) : '#797e93',
            }}
          />
        );
      })}
    </div>
  );
}

function SubItems({
  rows,
  people,
  options,
  lang,
  onSave,
  onAdd,
}: {
  rows: Row[];
  people: Employee[];
  options: StatusOption[];
  lang: string;
  onSave: (id: string, patch: Record<string, unknown>) => void;
  onAdd: (title: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="relative">
      {/* monday's tree line from the item to its sub-items */}
      <div className="absolute -start-5 top-0 bottom-4 border-s-2 border-line" />
      <table className="border-separate border-spacing-0 text-[13px]">
        <thead>
          <tr className="text-muted">
            <th className="w-9 border-y border-e border-s border-line" />
            <th className="min-w-56 border-y border-e border-line px-3 py-1.5 text-center font-normal">
              {t('mb.subitem')}
            </th>
            <th className="w-24 border-y border-e border-line px-2 py-1.5 text-center font-normal">
              {t('mb.owner')}
            </th>
            <th className="w-32 border-y border-e border-line px-2 py-1.5 text-center font-normal">
              {t('mb.status')}
            </th>
            <th className="w-32 border-y border-e border-line px-2 py-1.5 text-center font-normal">
              {t('mb.date')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.id} className="hover:bg-hover">
              <td className="border-b border-e border-s border-line text-center">
                <input type="checkbox" aria-label={t('mb.select')} className="accent-brand" />
              </td>
              <td className="border-b border-e border-line px-2 py-1">
                <EditableText
                  value={String(s['title'] ?? '')}
                  onSave={(v) => onSave(s.id, { title: v })}
                />
              </td>
              <td className="border-b border-e border-line text-center">
                <OwnerCell
                  value={(s['assignee_id'] as string | null) ?? null}
                  people={people}
                  onPick={(id) => onSave(s.id, { assignee_id: id })}
                />
              </td>
              <StatusCell
                value={s['status']}
                options={options}
                lang={lang}
                onPick={(v) => onSave(s.id, { status: v })}
              />
              <DateCell
                value={s['due_date']}
                lang={lang}
                onPick={(v) => onSave(s.id, { due_date: v })}
              />
            </tr>
          ))}
          <tr>
            <td className="border-b border-e border-s border-line" />
            <td colSpan={4} className="border-b border-e border-line px-2 py-1">
              <AddRow placeholder={t('mb.addSubitem')} onAdd={onAdd} />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

interface Activity {
  at: string;
  who: string | null;
  kind: 'created' | 'changed';
  changes: { field: string; from: unknown; to: unknown }[];
}

/** monday's item page, as a side panel: Updates and Activity Log. */
function ItemPanel({
  row,
  people,
  statuses,
  tab,
  onTab,
  onClose,
  onPosted,
}: {
  row: Row;
  people: Employee[];
  statuses: StatusOption[];
  tab: 'updates' | 'activity';
  onTab: (t: 'updates' | 'activity') => void;
  onClose: () => void;
  onPosted: () => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const updates = useQuery({
    queryKey: ['entity', 'proj.update', row.id, 'task_id', ''],
    queryFn: () => read<Row[]>('/v1/e/proj.update', { parentField: 'task_id', parentId: row.id }),
  });
  const activity = useQuery({
    queryKey: ['activity', 'proj.task', row.id],
    queryFn: () => read<Activity[]>('/v1/activity', { entity: 'proj.task', id: row.id }),
    enabled: tab === 'activity',
  });
  // The activity reads like monday's: column names and values, not keys and ids.
  const fieldName = (k: string) =>
    ({
      title: t('mb.item'),
      assignee_id: t('mb.owner'),
      status: t('mb.status'),
      due_date: t('mb.date'),
      group_id: t('mb.group'),
      priority: t('mb.priority'),
      progress: t('mb.progress'),
      start_date: t('mb.start'),
    })[k] ?? k;
  const shown = (k: string, v: unknown) => {
    if (v === null || v === undefined || v === '') return '—';
    if (k === 'assignee_id') return people.find((p) => p.id === v)?.name ?? '—';
    if (k === 'status') {
      const o = statuses.find((x) => x.value === v);
      return o ? loc(o.label, i18n.language) : String(v);
    }
    if (k === 'due_date') return shortDate(v, i18n.language);
    if (k === 'group_id') return '…';
    return String(v);
  };
  const when = (v: unknown) =>
    new Date(String(v)).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' });
  const post = async () => {
    if (!text.trim()) return;
    setErr('');
    try {
      await command('proj.update.create', { body: text.trim(), task_id: row.id });
      setText('');
      void qc.invalidateQueries({ queryKey: ['entity', 'proj.update', row.id] });
      onPosted();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return createPortal(
    <aside className="fixed inset-y-0 end-0 z-40 flex w-[min(560px,100vw)] flex-col border-s border-line bg-panel shadow-2xl">
      <div className="flex items-center gap-3 px-5 pt-4">
        <button
          type="button"
          aria-label={t('grid.cancel')}
          className="text-muted hover:text-fg"
          onClick={onClose}
        >
          <X size={18} />
        </button>
        <h2 className="min-w-0 flex-1 truncate text-[22px] font-semibold">
          {String(row['title'] ?? '')}
        </h2>
      </div>
      <div className="mt-3 flex gap-1 border-b border-line px-5 text-[13px]">
        {(
          [
            ['updates', t('mb.updates')],
            ['activity', t('mb.activity')],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => onTab(k)}
            className={`-mb-px border-b-2 px-3 py-2 ${tab === k ? 'border-brand text-fg' : 'border-transparent text-muted hover:text-fg'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'updates' ? (
        <>
          <div className="grid gap-2 p-5">
            <textarea
              className="min-h-24 rounded-lg border border-line bg-bg p-3 text-[13px] outline-none focus:border-brand"
              placeholder={t('mb.writeUpdateLong')}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void post();
              }}
            />
            {text.trim() && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="h-8 rounded-md bg-brand px-4 text-[13px] font-medium text-white"
                  onClick={() => void post()}
                >
                  {t('mb.post')}
                </button>
                {err && <span className="text-[12px] text-danger">{err}</span>}
              </div>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-5 pb-5">
            {(updates.data ?? []).length === 0 && !updates.isLoading ? (
              <div className="grid place-items-center gap-2 py-14 text-center">
                <MessageSquarePlus size={40} className="text-brand" />
                <div className="text-[16px] font-semibold">{t('mb.noUpdates')}</div>
                <div className="max-w-72 text-[13px] text-muted">{t('mb.noUpdatesHint')}</div>
              </div>
            ) : (
              <div className="grid gap-3">
                {[...(updates.data ?? [])]
                  .sort((a, b) =>
                    String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
                  )
                  .map((u) => (
                    <div key={u.id} className="rounded-lg border border-line p-4 text-[13.5px]">
                      <div className="whitespace-pre-wrap">{String(u['body'] ?? '')}</div>
                      {Boolean(u['created_at']) && (
                        <div className="mt-2 text-[11px] text-subtle">{when(u['created_at'])}</div>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-5">
          <div className="grid gap-2">
            {(activity.data ?? []).map((a, i) => (
              <div
                key={i}
                className="flex gap-3 rounded-md border border-line px-3 py-2 text-[13px]"
              >
                <span className="w-28 shrink-0 text-[11px] text-subtle">{when(a.at)}</span>
                <span className="min-w-0 flex-1">
                  <b className="font-medium">{a.who ?? '—'}</b>{' '}
                  {a.kind === 'created'
                    ? t('mb.created')
                    : a.changes
                        .map((c) =>
                          t('mb.changed', { field: fieldName(c.field), to: shown(c.field, c.to) }),
                        )
                        .join(' · ') || t('mb.changedSomething')}
                </span>
              </div>
            ))}
            {!activity.isLoading && !(activity.data ?? []).length && (
              <div className="py-10 text-center text-muted">{t('mb.noActivity')}</div>
            )}
          </div>
        </div>
      )}
    </aside>,
    document.body,
  );
}

/** monday's board toolbar: New item, Search, Person. */
export function BoardToolbar({
  people,
  search,
  onSearch,
  person,
  onPerson,
  onNewItem,
  children,
}: {
  people: Employee[];
  search: string;
  onSearch: (v: string) => void;
  person: string | null;
  onPerson: (id: string | null) => void;
  onNewItem: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-3 text-[13px]">
      <button
        type="button"
        onClick={onNewItem}
        className="flex h-8 items-center gap-1 rounded-md bg-brand px-3 font-medium text-white"
      >
        <Plus size={14} /> {t('mb.newItem')}
      </button>
      <label className="flex h-8 items-center gap-1.5 rounded-md px-2 text-muted hover:bg-hover">
        <Search size={14} />
        <input
          className="w-28 bg-transparent text-fg outline-none placeholder:text-muted"
          placeholder={t('mb.search')}
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
      </label>
      <label className="flex h-8 items-center gap-1.5 rounded-md px-2 text-muted hover:bg-hover">
        <UserRound size={14} />
        <select
          className="bg-transparent text-fg outline-none"
          value={person ?? ''}
          onChange={(e) => onPerson(e.target.value || null)}
        >
          <option value="">{t('mb.person')}</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {children}
    </div>
  );
}

export function useEmployees() {
  return useQuery({
    queryKey: ['entity', 'hr.employee', 'board'],
    queryFn: async () =>
      (await read<Row[]>('/v1/e/hr.employee')).map((e) => ({
        id: e.id,
        name: String(e['full_name'] ?? ''),
      })),
  });
}
