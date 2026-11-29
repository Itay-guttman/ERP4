import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Columns3, LayoutGrid, Plus, Table2 } from 'lucide-react';
import { command, read } from './finance.ts';
import { loc, ModulePage, useUiModules } from './ModulePages.tsx';
import { Screen, useSources } from './Screen.tsx';
import { BoardToolbar, MondayBoard, useEmployees } from './MondayBoard.tsx';
import { STATUS_HEX } from './status.tsx';
import { Tabs } from './ui.tsx';

/**
 * Tasks & projects, monday-style: each project is a board (table, kanban or cards), split into
 * coloured groups; each item has monday's four columns (item, owner, status, date), an updates
 * panel and sub-items under it. Selecting a task also opens its other child screens below it.
 */

type Row = Record<string, unknown> & { id: string };
type View = 'table' | 'kanban' | 'cards';
/** monday's four columns: the item (its name), owner, status and date. */
const BOARD_COLUMNS = ['assignee_id', 'status', 'due_date'];
const GROUP_COLORS = ['blue', 'green', 'purple', 'orange', 'pink', 'teal', 'red', 'navy'];
const PROJECT_COLOR: Record<string, string> = {
  planned: 'gray',
  active: 'blue',
  on_hold: 'orange',
  done: 'green',
};

export function TasksProjectsPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'boards' | 'projects' | 'all'>('boards');
  const tabs = (
    <div className="px-8 pt-7">
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['boards', t('board.boards')],
          ['projects', t('board.portfolio')],
          ['all', t('board.allScreens')],
        ]}
      />
    </div>
  );
  if (tab === 'boards')
    return (
      <div className="flex h-full flex-col">
        {tabs}
        <BoardView />
      </div>
    );
  return (
    <div>
      {tabs}
      <div className="-mt-7">
        {tab === 'projects' ? <Portfolio /> : <ModulePage moduleKey="proj" />}
      </div>
    </div>
  );
}

/** Every project in one table: status, owner, dates, budget, customer (table, kanban or cards). */
function Portfolio() {
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const src = sources.find((s) => s.name === 'proj.project');
  if (!src) return null;
  return (
    <div className="px-8 pt-10">
      <Screen
        s={src}
        ui={ui.data}
        sources={sources}
        show={['status', 'owner_id', 'customer_id', 'start_date', 'end_date', 'budget']}
      />
    </div>
  );
}

/** A local calendar day (not UTC: after midnight in Israel it is already tomorrow). */
const day = (plus: number) => {
  const d = new Date(Date.now() + plus * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function BoardView() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const taskSrc = sources.find((s) => s.name === 'proj.task');
  const projSrc = sources.find((s) => s.name === 'proj.project');
  const projects = useQuery({
    queryKey: ['entity', 'proj.project', 'board'],
    queryFn: () => read<Row[]>('/v1/e/proj.project'),
  });
  const [active, setActive] = useState<string | null>(null);
  const project = (projects.data ?? []).find((p) => p.id === active) ?? projects.data?.[0];
  const groups = useQuery({
    queryKey: ['entity', 'proj.group', project?.id ?? '', 'project_id', ''],
    queryFn: () =>
      read<Row[]>('/v1/e/proj.group', { parentField: 'project_id', parentId: project?.id ?? '' }),
    enabled: Boolean(project),
  });
  const tasks = useQuery({
    queryKey: ['entity', 'proj.task', project?.id ?? '', 'project_id', ''],
    queryFn: () =>
      read<Row[]>('/v1/e/proj.task', { parentField: 'project_id', parentId: project?.id ?? '' }),
    enabled: Boolean(project),
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [view, setView] = useState<View>(() => {
    try {
      return (localStorage.getItem('erp4.board.view') as View | null) ?? 'table';
    } catch {
      return 'table';
    }
  });
  const pickView = (v: View) => {
    setView(v);
    try {
      localStorage.setItem('erp4.board.view', v);
    } catch {
      /* private window */
    }
  };
  const [details, setDetails] = useState(false);
  const [search, setSearch] = useState('');
  const [personFilter, setPersonFilter] = useState<string | null>(null);
  const [newItem, setNewItem] = useState(0);
  const people = useEmployees();
  const sorted = useMemo(
    () =>
      [...(groups.data ?? [])].sort(
        (a, b) => Number(a['position'] ?? 0) - Number(b['position'] ?? 0),
      ),
    [groups.data],
  );
  const all = tasks.data ?? [];
  const done = all.filter((x) => x['status'] === 'done').length;
  const refresh = () => void qc.invalidateQueries({ queryKey: ['entity'] });

  /** A new board opens like monday's: two groups with sample items, statuses, dates, sub-items. */
  const newBoard = async () => {
    const name = window.prompt(t('board.boardName'));
    if (!name?.trim()) return;
    setBusy(true);
    setMsg('');
    let created = '';
    try {
      const p = await command<{ id: string }>('proj.project.create', {
        name: name.trim(),
        status: 'active',
        start_date: day(0),
      });
      created = p.id;
      const g: string[] = [];
      for (const [i, n] of [t('board.thisWeek'), t('board.nextWeek')].entries())
        g.push(
          (
            await command<{ id: string }>('proj.group.create', {
              name: n,
              project_id: p.id,
              color: GROUP_COLORS[i],
              position: String(i),
            })
          ).id,
        );
      const sample: [number, string, string | null, number][] = [
        [0, t('board.sample', { n: 1 }), 'in_progress', 2],
        [0, t('board.sample', { n: 2 }), 'done', 1],
        [0, t('board.sample', { n: 3 }), null, 4],
        [1, t('board.sample', { n: 4 }), null, 8],
        [1, t('board.sample', { n: 5 }), null, 10],
      ];
      let third = '';
      for (const [gi, title, status, d] of sample) {
        const r = await command<{ id: string }>('proj.task.create', {
          title,
          project_id: p.id,
          group_id: g[gi],
          ...(status ? { status } : {}),
          due_date: day(d),
        });
        if (title === t('board.sample', { n: 3 })) third = r.id;
      }
      await Promise.all(
        ['a', 'b', 'c'].map((x) =>
          command('proj.subtask.create', { title: `3${x}`, task_id: third }),
        ),
      );
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      // Whatever was made shows (a failed sample leaves the board usable).
      if (created) setActive(created);
      refresh();
      setBusy(false);
    }
  };
  const newGroup = async () => {
    if (!project) return;
    const name = window.prompt(t('board.groupName'));
    if (!name?.trim()) return;
    try {
      await command('proj.group.create', {
        name: name.trim(),
        project_id: project.id,
        color: GROUP_COLORS[sorted.length % GROUP_COLORS.length],
        position: String(sorted.length),
      });
      refresh();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  // The project's status as the company named and coloured it (Edit labels).
  const views = useQuery({
    queryKey: ['ui-views'],
    queryFn: () =>
      read<
        {
          view: string;
          labels?: Record<string, Record<string, { he: string; en: string; color?: string }>>;
        }[]
      >('/v1/ui/views'),
  });
  const own = views.data?.find((v) => v.view === 'proj.project')?.labels?.['status'] ?? {};
  const statusLabel = (v: unknown) =>
    loc(
      own[String(v)] ??
        (projSrc?.fields.find((f) => f.key === 'status')?.options ?? []).find((o) => o.value === v)
          ?.label ?? { he: String(v ?? ''), en: String(v ?? '') },
      lang,
    );
  const statusHex = (v: unknown) =>
    STATUS_HEX[own[String(v)]?.color ?? PROJECT_COLOR[String(v)] ?? 'gray'] ?? STATUS_HEX['gray'];

  return (
    <div className="flex min-h-0 flex-1">
      <aside className="w-60 shrink-0 border-e border-line p-3">
        <div className="mb-2 flex items-center gap-2 px-2 text-[13px] font-semibold">
          <LayoutGrid size={14} /> {t('board.projects')}
        </div>
        {(projects.data ?? []).map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => {
              setActive(p.id);
            }}
            className={`flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-start text-[13px] ${project?.id === p.id ? 'bg-secondary font-medium' : 'hover:bg-hover'}`}
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ background: statusHex(p['status']) }}
            />
            <span className="truncate">{String(p['name'] ?? '')}</span>
          </button>
        ))}
        <button
          type="button"
          disabled={busy}
          onClick={() => void newBoard()}
          className="mt-2 w-full rounded-md border border-dashed border-line px-3 py-1.5 text-[13px] text-brand"
        >
          {busy ? '…' : `+ ${t('board.newBoard')}`}
        </button>
        {msg && <div className="mt-2 text-[12px] text-danger">{msg}</div>}
      </aside>
      <div className="min-w-0 flex-1 overflow-auto px-8 py-6">
        {!project || !taskSrc ? (
          <div className="text-[13px] text-muted">{t('board.empty')}</div>
        ) : (
          <div className="grid gap-5">
            {/* The project: what it is, who runs it, when, and how far along. */}
            <div className="grid gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-xl font-semibold tracking-tight">{String(project['name'])}</h1>
                <span
                  className="rounded-full px-2.5 py-0.5 text-[12px] font-medium text-white"
                  style={{
                    background: statusHex(project['status']),
                  }}
                >
                  {statusLabel(project['status'])}
                </span>
                <span className="text-[12px] text-muted">
                  {[project['start_date'], project['end_date']].filter(Boolean).join(' – ')}
                </span>
                <button
                  type="button"
                  className="text-[12px] text-brand underline-offset-2 hover:underline"
                  onClick={() => setDetails((d) => !d)}
                >
                  {details ? t('board.hideDetails') : t('board.projectDetails')}
                </button>
              </div>
              <div className="flex items-center gap-3">
                <div className="h-2 w-64 overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${all.length ? Math.round((done / all.length) * 100) : 0}%`,
                      background: STATUS_HEX['green'],
                    }}
                  />
                </div>
                <span className="text-[12px] text-muted">
                  {t('board.progress', { done, n: all.length })}
                </span>
              </div>
              {details && projSrc && (
                <Screen s={projSrc} ui={ui.data} sources={sources} only={[project.id]} compact />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex rounded-md border border-line p-0.5">
                {(
                  [
                    ['table', Table2, t('board.viewTable')],
                    ['kanban', Columns3, t('board.viewKanban')],
                    ['cards', LayoutGrid, t('board.viewCards')],
                  ] as const
                ).map(([v, Icon, label]) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => pickView(v)}
                    className={`flex h-7 items-center gap-1 rounded px-2.5 text-[12px] ${view === v ? 'bg-secondary font-medium text-fg' : 'text-muted hover:text-fg'}`}
                  >
                    <Icon size={13} /> {label}
                  </button>
                ))}
              </div>
              <span className="text-[12px] text-muted">{t('board.count', { n: all.length })}</span>
            </div>
            {view !== 'table' ? (
              <Screen
                key={`${project.id}-${view}`}
                s={taskSrc}
                ui={ui.data}
                sources={sources}
                parent={{
                  field: 'project_id',
                  id: project.id,
                  title: String(project['name']),
                  entityLabel: loc({ he: 'פרויקט', en: 'Project' }, lang),
                }}
                show={BOARD_COLUMNS}
                layout={view}
                compact
              />
            ) : (
              <>
                <BoardToolbar
                  people={people.data ?? []}
                  search={search}
                  onSearch={setSearch}
                  person={personFilter}
                  onPerson={setPersonFilter}
                  onNewItem={() => setNewItem((n) => n + 1)}
                />
                <MondayBoard
                  key={project.id}
                  projectId={project.id}
                  groups={[
                    ...sorted.map((g) => ({
                      id: g.id,
                      name: String(g['name'] ?? ''),
                      color: String(g['color'] ?? 'blue'),
                    })),
                    // Items with no group still show (monday has none, older data may).
                    ...(all.some((x) => !x['group_id'])
                      ? [{ id: '', name: t('board.noGroup'), color: 'gray' }]
                      : []),
                  ]}
                  tasks={all}
                  onRefresh={refresh}
                  newItemSignal={newItem}
                  search={search}
                  person={personFilter}
                />
                <button
                  type="button"
                  className="flex w-fit items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-[13px] hover:bg-hover"
                  onClick={() => void newGroup()}
                >
                  <Plus size={14} /> {t('mb.addGroup')}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
