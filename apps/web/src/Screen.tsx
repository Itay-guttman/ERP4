import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import i18n from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileText,
  CircleDot,
  MessageSquarePlus,
  Columns3,
  Hash,
  LayoutGrid,
  Link2,
  Mail,
  ListFilter,
  Pencil,
  Phone,
  Play,
  Printer,
  Plus,
  Settings2,
  Star,
  Table2,
  Text,
  Trash2,
  Type,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { command, read } from './finance.ts';
import { useEmployees } from './MondayBoard.tsx';
import { useShortcut, type ShortcutEvent } from './shortcuts.ts';
import { loadIdentity } from './api.ts';
import { button, input } from './ui.tsx';
import { useDrill } from './drill-context.ts';
import { setAssistantContext } from './assistant-context.ts';
import { hexOf, MEANING, StatusChip, StatusPicker, type StatusOption } from './status.tsx';
import {
  applyTools,
  ColumnMenu,
  isActive,
  type ColAccess,
  type ColFilter,
  type ColKind,
  type Sort,
} from './grid-tools.tsx';
import {
  FieldInput,
  RefLabels,
  loc,
  useCell,
  type EntityDef,
  type FieldDef,
  type Localized,
  type Row,
  type UiModules,
} from './ModulePages.tsx';

/**
 * One screen (Priority's "form"): a list with its record form, and below it the screens of
 * records that point at the selected row (sub-forms), down to grandchildren. The same engine runs
 * module tables (CRM, HR, projects...) and the core documents (customers, orders, deliveries,
 * invoices...). Each company picks the layout (table, cards, kanban) and adds its own typed
 * columns with the narrow "+" column at the end of the table, as in monday.com.
 */

export interface SField extends FieldDef {
  readonly?: boolean;
  childLabel?: Localized;
  input?: string;
  createOnly?: boolean;
}
export interface FormAction {
  key: string;
  label: Localized;
  command: string;
  from: Record<string, string>;
  date?: string;
  rate?: string;
  fixed?: Record<string, unknown>;
  when?: { field: string; in: string[] };
}
export interface FormDefDto {
  name: string;
  module: string;
  label: Localized;
  plural: Localized;
  display: string;
  fields: SField[];
  create?: { command: string; lines?: { key: string; label: Localized; fields: SField[] } };
  update?: { command: string };
  customTable?: string;
  actions?: FormAction[];
  /** Printable documents of this form (variant '' is the main one). */
  prints?: PrintVariant[];
}

export interface PrintVariant {
  variant: string;
  label: Localized;
}

/** What a screen needs to know about its records, whatever engine holds them. */
export interface Source {
  name: string;
  label: Localized;
  plural: Localized;
  display: string;
  fields: SField[];
  listPath: string;
  create?: FormDefDto['create'];
  update?: FormDefDto['update'];
  /** How added columns are written: through the entity's update, or form.setCustom. */
  custom: 'entity' | 'form' | false;
  actions: FormAction[];
  /** Printable documents (legal ones: original, then copies). */
  prints?: PrintVariant[];
  /** Optional fields shown until the company picks its own columns. */
  defaultFields?: string[];
  /** Tables built in Studio: their own data API, real columns, and inline editing of every cell. */
  io?: {
    list: (parentId?: string) => Promise<Row[]>;
    create: (values: Record<string, unknown>) => Promise<{ id?: string }>;
    update: (id: string, values: Record<string, unknown>) => Promise<void>;
    /** "+" adds a real column (a Studio changeset) instead of a company column. */
    addColumn: (type: CustomType, label: Localized) => Promise<void>;
    /** Rename a column (double-click its header). */
    renameColumn?: (key: string, label: Localized) => Promise<void>;
  };
}

export const fromEntity = (e: EntityDef & { customizable?: boolean }): Source => ({
  name: e.name,
  label: e.label,
  plural: e.plural,
  display: e.display,
  fields: e.fields,
  listPath: `/v1/e/${e.name}`,
  ...(e.readonly
    ? {}
    : { create: { command: `${e.name}.create` }, update: { command: `${e.name}.update` } }),
  custom: e.customizable === false || e.readonly ? false : 'entity',
  actions: e.recordActions ?? [],
  ...(e.defaultFields?.length ? { defaultFields: e.defaultFields } : {}),
});

export const fromForm = (f: FormDefDto): Source => ({
  name: f.name,
  label: f.label,
  plural: f.plural,
  display: f.display,
  fields: f.fields,
  listPath: `/v1/f/${f.name}`,
  ...(f.create ? { create: f.create } : {}),
  ...(f.update ? { update: f.update } : {}),
  custom: f.customTable ? 'form' : false,
  actions: f.actions ?? [],
  ...(f.prints?.length ? { prints: f.prints } : {}),
});

export function useForms() {
  return useQuery({ queryKey: ['doc-forms'], queryFn: () => read<FormDefDto[]>('/v1/forms') });
}

/** Every screen source: module tables and core forms. */
export function useSources(ui: UiModules | undefined): Source[] {
  const forms = useForms();
  return useMemo(
    () => [
      ...(forms.data ?? []).map(fromForm),
      ...(ui?.modules ?? []).flatMap((m) => m.entities.map(fromEntity)),
    ],
    [forms.data, ui],
  );
}

export type CustomType =
  | 'text'
  | 'longtext'
  | 'number'
  | 'money'
  | 'date'
  | 'checkbox'
  | 'status'
  | 'email'
  | 'phone'
  | 'url'
  | 'rating'
  | 'people';
interface CustomField {
  entity: string;
  key: string;
  type: CustomType;
  label: Localized;
  options: { value: string; label: Localized; color?: string }[];
}
interface ViewRow {
  view: string;
  fields: string[];
  layout: 'table' | 'cards' | 'kanban';
  group_by: string | null;
  hidden?: string[];
  col_order?: string[];
  widths?: Record<string, number>;
  styles?: Record<string, 'fill' | 'pill'>;
  lanes?: string[];
  /** The company's names and colours for built-in status labels. */
  labels?: Record<string, Record<string, { he: string; en: string; color?: string }>>;
  /** Sub-screens as the company arranged them: order and hidden ("<screen>.<field>"). */
  child_order?: string[];
  child_hidden?: string[];
}

/** One step of the path to a sub-screen: Customer "Acme" › Order "1042" › Lines. */
export interface Crumb {
  label: string;
  title: string;
}
type Layout = ViewRow['layout'];

/** Built-in status fields with the company's names and colours (and colours by meaning). */
function withLabels(s: Source, labels: ViewRow['labels']): Source {
  if (!s.fields.some((f) => f.type === 'status')) return s;
  return {
    ...s,
    fields: s.fields.map((f) =>
      f.type !== 'status'
        ? f
        : {
            ...f,
            options: (f.options ?? []).map((o) => {
              const own = labels?.[f.key]?.[o.value];
              return {
                ...o,
                label: own ? { he: own.he, en: own.en } : o.label,
                color:
                  own?.color ??
                  (o as { color?: string }).color ??
                  STATUS_COLOR[o.value] ??
                  MEANING[o.value],
              };
            }),
          },
    ),
  };
}

/** A column on screen: a built-in field or one the company added. */
interface Col {
  key: string;
  label: Localized;
  kind: 'field' | 'custom';
  field?: SField;
  custom?: CustomField;
}

const TYPES: { type: CustomType; icon: LucideIcon; he: string; en: string }[] = [
  { type: 'status', icon: CircleDot, he: 'סטטוס', en: 'Status' },
  { type: 'text', icon: Type, he: 'טקסט', en: 'Text' },
  { type: 'number', icon: Hash, he: 'מספר', en: 'Number' },
  { type: 'date', icon: Calendar, he: 'תאריך', en: 'Date' },
  { type: 'money', icon: Wallet, he: 'סכום', en: 'Amount' },
  { type: 'checkbox', icon: CheckSquare, he: 'תיבת סימון', en: 'Checkbox' },
  { type: 'rating', icon: Star, he: 'דירוג', en: 'Rating' },
  { type: 'people', icon: Users, he: 'אנשים', en: 'People' },
  { type: 'longtext', icon: Text, he: 'טקסט ארוך', en: 'Long text' },
  { type: 'email', icon: Mail, he: 'אימייל', en: 'Email' },
  { type: 'phone', icon: Phone, he: 'טלפון', en: 'Phone' },
  { type: 'url', icon: Link2, he: 'קישור', en: 'Link' },
];

const DEFAULT_STATUS = [
  { value: 'todo', label: { he: 'לא התחיל', en: 'Not started' }, color: 'gray' },
  { value: 'working', label: { he: 'בעבודה', en: 'Working on it' }, color: 'orange' },
  { value: 'stuck', label: { he: 'תקוע', en: 'Stuck' }, color: 'red' },
  { value: 'done', label: { he: 'הושלם', en: 'Done' }, color: 'green' },
];

/** Built-in statuses get colors by meaning. */
const STATUS_COLOR: Record<string, string> = {
  open: 'blue',
  new: 'blue',
  partial: 'orange',
  delivered: 'purple',
  received: 'purple',
  invoiced: 'green',
  billed: 'green',
  paid: 'green',
  done: 'green',
  won: 'green',
  cancelled: 'gray',
  lost: 'red',
};

const valueOf = (r: Row, c: Col): unknown =>
  c.kind === 'custom' ? (r['custom'] as Record<string, unknown> | undefined)?.[c.key] : r[c.key];

const today = () => new Date().toISOString().slice(0, 10);
const EMPTY_WIDTHS: Record<string, number> = {};
const EMPTY_STYLES: Record<string, 'fill' | 'pill'> = {};
const EMPTY_LANES: string[] = [];

/** Opens the printable document in a new window (the first print is the original). */
/**
 * The original document of the selected record (an invoice, a receipt, a quote) beside its fields,
 * as Stampli and Priority show it: the archived file itself, never a copy.
 */
function FilePreview({ s, row }: { s: Source; row: Row }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const field = s.fields.find((f) => f.type === 'ref' && f.ref === 'spend.file');
  const fileId = s.name === 'spend.file' ? row.id : field ? row[field.key] : null;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (typeof fileId !== 'string' || !fileId) return;
    let alive = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    // Fetched with the person's own credentials, then shown from memory (works with every login).
    void (async () => {
      try {
        const id = await loadIdentity();
        const r = await fetch(
          `/v1/spend/files/${encodeURIComponent(fileId)}?companyId=${encodeURIComponent(id.companyId)}`,
          { headers: { 'x-erp4-user': id.userId, 'x-erp4-companies': id.companyIds.join(',') } },
        );
        if (!r.ok) throw new Error(String(r.status));
        made = URL.createObjectURL(await r.blob());
        if (alive) setUrl(made);
      } catch {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [fileId]);
  if (typeof fileId !== 'string' || !fileId) return null;
  return (
    <div className="rounded-md border border-line bg-panel">
      <div className="flex items-center gap-2 px-3 py-2 text-[13px]">
        <FileText size={14} className="text-muted" />
        <button
          type="button"
          className="font-medium hover:underline"
          onClick={() => setOpen(!open)}
        >
          {open ? t('scr.hideFile') : t('scr.showFile')}
        </button>
        {url && (
          <a
            className="ms-auto text-muted hover:text-fg"
            href={url}
            target="_blank"
            rel="noreferrer"
          >
            {t('scr.openFile')}
          </a>
        )}
      </div>
      {open && failed && (
        <div className="px-3 pb-3 text-[13px] text-danger">{t('scr.fileFailed')}</div>
      )}
      {open && url && (
        <iframe
          title={t('scr.showFile')}
          src={url}
          className="h-[560px] w-full rounded-b-md border-t border-line bg-white"
        />
      )}
    </div>
  );
}

export async function printDoc(form: string, id: string, variant = ''): Promise<void> {
  const w = window.open('', '_blank');
  const who = await loadIdentity();
  const v = variant ? `&variant=${encodeURIComponent(variant)}` : '';
  // The document prints in the app's language.
  const lang = i18n.language === 'he' ? 'he' : 'en';
  const r = await fetch(`/v1/print/${form}/${id}?companyId=${who.companyId}${v}&lang=${lang}`, {
    headers: { 'x-erp4-user': who.userId, 'x-erp4-companies': who.companyIds.join(',') },
  });
  const html = await r.text();
  if (w) {
    w.document.open();
    w.document.write(html);
    w.document.close();
  }
}

/** Which fields a kanban can group by: built-in or added status columns. */
function groupables(s: Source, customs: CustomField[]): Col[] {
  return [
    ...s.fields
      .filter((f) => f.type === 'status')
      .map((f) => ({ key: f.key, label: f.label, kind: 'field' as const, field: f })),
    ...customs
      .filter((c) => c.type === 'status')
      .map((c) => ({ key: c.key, label: c.label, kind: 'custom' as const, custom: c })),
  ];
}

export function Screen({
  s: base,
  ui,
  sources,
  parent,
  depth = 0,
  only,
  defaults,
  show,
  compact = false,
  layout: forced,
  onOpenItem,
  expandRow,
  hideChildren,
  trail = [],
}: {
  s: Source;
  ui: UiModules | undefined;
  sources: Source[];
  /** Drill-down: show only these records (the first one selected, with its sub-screens). */
  only?: string[] | undefined;
  /** Values every new record here starts with (a board's project). */
  defaults?: Record<string, unknown> | undefined;
  /** Columns shown here by default (a board shows status, owner, priority, date). */
  show?: string[] | undefined;
  /** No toolbar (board groups): just the table. */
  compact?: boolean;
  /** Show this layout here whatever the screen's saved one (a board's view switch). */
  layout?: Layout | undefined;
  /** monday: an updates icon on each item that opens its panel. */
  onOpenItem?: ((r: Row) => void) | undefined;
  /** monday: an arrow on each item that opens its sub-items under it. */
  expandRow?: ((r: Row) => ReactNode) | undefined;
  /** Child screens already shown elsewhere (a board's inline sub-items and updates panel). */
  hideChildren?: string[] | undefined;
  /** For a child screen: the reference field and the selected parent row. */
  parent?: { field: string; id: string; title: string; entityLabel: string };
  /** Every ancestor above this screen, top first (Priority's path down the sub-levels). */
  trail?: Crumb[] | undefined;
  depth?: number;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const views = useQuery({
    queryKey: ['ui-views'],
    queryFn: () => read<ViewRow[]>('/v1/ui/views'),
  });
  const ownLabels = views.data?.find((v) => v.view === base.name)?.labels;
  const s = useMemo(() => withLabels(base, ownLabels), [base, ownLabels]);
  /** The filter box searches every row on the server (after a short pause in typing). */
  const [serverQ, setServerQ] = useState('');
  const params: Record<string, string> = {
    ...(parent ? { parentField: parent.field, parentId: parent.id } : {}),
    ...(serverQ && !s.io ? { q: serverQ } : {}),
    // A drill-down window reads exactly its records, however old.
    ...(only?.length && !s.io ? { ids: only.slice(0, 1000).join(',') } : {}),
  };
  const rows = useQuery({
    queryKey: [
      'entity',
      s.name,
      parent?.id ?? '',
      parent?.field ?? '',
      s.io ? '' : serverQ,
      only?.join(',') ?? '',
    ],
    queryFn: () => (s.io ? s.io.list(parent?.id) : read<Row[]>(s.listPath, params)),
  });
  const fieldsQ = useQuery({
    queryKey: ['ui-fields'],
    queryFn: () => read<CustomField[]>('/v1/ui/fields'),
  });
  const view = views.data?.find((v) => v.view === s.name);
  const customs = s.custom ? (fieldsQ.data ?? []).filter((c) => c.entity === s.name) : [];
  const extra = [...(view?.fields ?? s.defaultFields ?? []), ...(show ?? [])];
  const layout: Layout = forced ?? view?.layout ?? 'table';

  // Minimal by default: required fields, the record's name and computed facts; "+" adds the rest.
  const hidden = view?.hidden ?? [];
  /** Shown before the company's own choices: required, the name, computed facts. */
  const isShown = (f: SField) =>
    (f.required ||
      f.key === s.display ||
      extra.includes(f.key) ||
      (f.readonly === true && f.list !== false) ||
      (Boolean(s.io) && f.list !== false)) &&
    !(parent && f.key === parent.field) &&
    !(defaults && f.key in defaults);
  const cols: Col[] = [
    ...s.fields
      .filter((f) => isShown(f) && (f.list !== false || extra.includes(f.key)))
      .filter((f) => f.key === s.display || !hidden.includes(f.key))
      .map((f) => ({ key: f.key, label: f.label, kind: 'field' as const, field: f })),
    ...customs
      .filter((c) => !hidden.includes(c.key))
      .map((c) => ({ key: c.key, label: c.label, kind: 'custom' as const, custom: c })),
  ];
  // The company's column order (dragged in the header); the first column stays first.
  const order = view?.col_order ?? [];
  if (order.length > 1 && cols.length > 2) {
    const [head, ...rest] = cols;
    const at = (k: string) => {
      const i = order.indexOf(k);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    rest.sort((x, y) => at(x.key) - at(y.key));
    cols.splice(0, cols.length, head as Col, ...rest);
  }
  const shownKeys = new Set(cols.map((c) => c.key));

  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<{ row: Row | null; prefill?: Record<string, unknown> } | null>(
    null,
  );
  const [filter, setFilter] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [actionDate, setActionDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const filterRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => setServerQ(filter.trim()), 300);
    return () => clearTimeout(timer);
  }, [filter]);
  const [rate, setRate] = useState('');
  const companies = useQuery({
    queryKey: ['companies'],
    queryFn: () => read<{ id: string; functional_currency: string }[]>('/v1/core/companies'),
  });
  const functional = companies.data?.[0]?.functional_currency;
  const shown = (rows.data ?? []).filter(
    (r) =>
      (!only || only.includes(r.id)) &&
      (!filter || JSON.stringify(r).toLowerCase().includes(filter.toLowerCase())),
  );
  // A drill-down window opens with its record selected, so its sub-screens show at once.
  useEffect(() => {
    if (only?.length === 1 && rows.data) setSelected(only[0] ?? null);
  }, [only, rows.data]);
  const selectedRow = shown.find((r) => r.id === selected) ?? null;
  // The crystal ball knows the screen you are on and the record you selected.
  useEffect(() => {
    if (depth === 0 || selectedRow)
      setAssistantContext({
        screen: s.name.startsWith('studio.') ? undefined : s.name,
        screenLabel: loc(s.plural, lang),
        record: selectedRow ?? undefined,
      });
  }, [s.name, s.plural, lang, depth, selectedRow]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['entity'] });
    void qc.invalidateQueries({ queryKey: ['ref'] });
  };
  const setCustom = async (id: string, values: Record<string, unknown>) => {
    if (s.custom === 'form') await command('form.setCustom', { form: s.name, id, custom: values });
    else if (s.update) await command(s.update.command, { id, custom: values });
  };
  const update = async (r: Row, c: Col, v: unknown) => {
    setMsg(null);
    try {
      if (c.kind === 'custom') await setCustom(r.id, { [c.key]: v });
      else if (s.io) await s.io.update(r.id, { [c.key]: v });
      else if (s.update)
        await command(s.update.command, { id: r.id, [c.field?.input ?? c.key]: v });
      refresh();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  const saveColumns = async (x: {
    order?: string[];
    widths?: Record<string, number>;
    styles?: Record<string, 'fill' | 'pill'>;
    lanes?: string[];
    labels?: ViewRow['labels'];
  }) => {
    try {
      await command('ui.setColumns', { view: s.name, ...x });
      await qc.invalidateQueries({ queryKey: ['ui-views'] });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  // Hiding never deletes data: the column comes back from "+".
  const hideColumn = async (key: string) => {
    try {
      if (extra.includes(key))
        await command('ui.setView', { view: s.name, fields: extra.filter((k) => k !== key) });
      if (!hidden.includes(key))
        await command('ui.setHidden', { view: s.name, hidden: [...hidden, key] });
      await qc.invalidateQueries({ queryKey: ['ui-views'] });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  // The last row: Studio tables add the record at once; other screens open the full form with
  // the name filled in (they have more required fields).
  const addRow = async (text: string) => {
    setMsg(null);
    const onlyName = s.fields.every(
      (f) => !f.required || f.readonly || f.key === s.display || (parent && f.key === parent.field),
    );
    if (s.io && onlyName) {
      try {
        const r = await s.io.create({
          ...defaults,
          [s.display]: text,
          ...(parent ? { [parent.field]: parent.id } : {}),
        });
        refresh();
        if (r.id) setSelected(r.id);
      } catch (err) {
        setMsg({ ok: false, text: (err as Error).message });
      }
      return;
    }
    setForm({ row: null, prefill: { ...defaults, ...(text ? { [s.display]: text } : {}) } });
  };
  const setLayout = (l: Layout, groupBy?: string) =>
    command('ui.setLayout', {
      view: s.name,
      layout: l,
      ...(groupBy ? { groupBy } : {}),
    }).then(() => qc.invalidateQueries({ queryKey: ['ui-views'] }));

  const runAction = async (a: FormAction, r: Row) => {
    setBusy(true);
    setMsg(null);
    try {
      const body: Record<string, unknown> = {};
      for (const [k, from] of Object.entries(a.from)) body[k] = r[from];
      if (a.date) body[a.date] = actionDate;
      if (a.rate && rate) body[a.rate] = rate;
      Object.assign(body, a.fixed ?? {});
      await command(a.command, body);
      setMsg({ ok: true, text: `${loc(a.label, lang)} ✓` });
      refresh();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  // Priority keys on the top screen: Ctrl+Enter new record, Esc closes, F11 query mode.
  const onKey = useCallback(
    (k: ShortcutEvent) => {
      if (depth > 0) return;
      if (k === 'new-record' && (s.create || s.io))
        setForm({ row: null, ...(defaults ? { prefill: defaults } : {}) });
      else if (k === 'escape') setForm(null);
      else if (k === 'query-mode') filterRef.current?.focus();
    },
    [depth, s.create, s.io],
  );
  useShortcut(onKey);

  // Children: every screen whose reference field points at this one (sub-forms).
  const children = useMemo(
    () =>
      sources.flatMap((c) =>
        c.fields
          .filter((f) => f.type === 'ref' && f.ref === s.name)
          .map((f) => ({ source: c, field: f.key })),
      ),
    [sources, s.name],
  );
  const shownChildren = hideChildren
    ? children.filter((c) => !hideChildren.includes(c.source.name))
    : children;

  const groupCols = groupables(s, customs);
  const groupBy = groupCols.find((g) => g.key === view?.group_by) ?? groupCols[0];
  const actions = selectedRow
    ? s.actions.filter(
        (a) => !a.when || a.when.in.includes(String(selectedRow[a.when.field] ?? '')),
      )
    : [];
  const canEdit = Boolean(s.update) || Boolean(s.custom) || Boolean(s.io);

  return (
    <div
      data-level={depth}
      className={`flex flex-col gap-3 ${depth > 0 ? 'rounded-lg border border-line bg-panel/60 p-3' : ''}`}
    >
      <div className={`flex flex-wrap items-center gap-2 ${compact ? 'hidden' : ''}`}>
        {parent && (
          <nav
            aria-label={t('sub.path')}
            className="flex flex-wrap items-center gap-1 text-[13px] text-muted"
          >
            {trail.map((c, i) => (
              <Fragment key={i}>
                <button
                  type="button"
                  className="rounded px-1 hover:bg-hover hover:text-fg"
                  onClick={(e) =>
                    // The ancestor at that level (a drill-down window has its own levels).
                    e.currentTarget
                      .closest(`[data-level="${i}"]`)
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }
                >
                  {c.label}: <span className="font-medium text-fg">{c.title}</span>
                </button>
                {lang === 'he' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
              </Fragment>
            ))}
            <span className="font-medium text-fg">{loc(s.plural, lang)}</span>
          </nav>
        )}
        {(s.create || s.io) && (
          <button
            type="button"
            className={`${button} flex items-center gap-1`}
            onClick={() => setForm({ row: null, ...(defaults ? { prefill: defaults } : {}) })}
          >
            <Plus size={14} /> {t('scr.new', { what: loc(s.label, lang) })}
          </button>
        )}
        <input
          ref={filterRef}
          className={`${input} w-48`}
          placeholder={t('mod.filter')}
          value={filter}
          onChange={(ev) => setFilter(ev.target.value)}
        />
        <span className="text-xs text-subtle">{t('scr.count', { n: shown.length })}</span>
        <div className="ms-auto flex items-center gap-1 rounded-md border border-line p-0.5">
          {(
            [
              ['table', Table2, t('scr.table')],
              ['cards', LayoutGrid, t('scr.cards')],
              ['kanban', Columns3, t('scr.kanban')],
            ] as [Layout, LucideIcon, string][]
          ).map(([l, Icon, label]) => (
            <button
              key={l}
              type="button"
              title={label}
              aria-label={label}
              disabled={l === 'kanban' && !groupCols.length}
              onClick={() => void setLayout(l, l === 'kanban' ? groupBy?.key : undefined)}
              className={`flex h-7 items-center gap-1 rounded px-2 text-xs disabled:opacity-30 ${layout === l ? 'bg-secondary font-medium text-fg' : 'text-muted hover:text-fg'}`}
            >
              <Icon size={14} strokeWidth={1.75} />
              <span className="hidden sm:inline">{label}</span>
            </button>
          ))}
        </div>
        {layout === 'kanban' && groupCols.length > 1 && (
          <select
            className={input}
            value={groupBy?.key}
            aria-label={t('scr.groupBy')}
            onChange={(ev) => void setLayout('kanban', ev.target.value)}
          >
            {groupCols.map((g) => (
              <option key={g.key} value={g.key}>
                {t('scr.groupBy')}: {loc(g.label, lang)}
              </option>
            ))}
          </select>
        )}
      </div>

      {(actions.length > 0 || s.prints) && selectedRow && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-panel px-3 py-2 text-[13px]">
          <span className="text-muted">
            {loc(s.label, lang)} {String(selectedRow[s.display] ?? '')}:
          </span>
          {actions.some((a) => a.rate) &&
            Boolean(selectedRow['currency']) &&
            functional &&
            selectedRow['currency'] !== functional && (
              <input
                dir="ltr"
                className={`${input} h-7 w-28`}
                placeholder={t('scr.rate', { ccy: String(selectedRow['currency']) })}
                title={t('scr.rate', { ccy: String(selectedRow['currency']) })}
                value={rate}
                onChange={(ev) => setRate(ev.target.value)}
              />
            )}
          {actions.some((a) => a.date) && (
            <input
              type="date"
              className={`${input} h-7`}
              value={actionDate}
              onChange={(ev) => setActionDate(ev.target.value)}
              aria-label={t('scr.actionDate')}
            />
          )}
          {s.prints?.map((p) => (
            <button
              key={p.variant}
              type="button"
              onClick={() => void printDoc(s.name, selectedRow.id, p.variant)}
              className="flex h-7 items-center gap-1 rounded-md border border-line px-2.5 hover:bg-hover"
            >
              <Printer size={12} /> {loc(p.label, lang)}
            </button>
          ))}
          {actions.map((a) => (
            <button
              key={a.key}
              type="button"
              disabled={busy}
              onClick={() => void runAction(a, selectedRow)}
              className="flex h-7 items-center gap-1 rounded-md border border-line px-2.5 hover:bg-hover disabled:opacity-40"
            >
              <Play size={12} /> {loc(a.label, lang)}
            </button>
          ))}
        </div>
      )}

      {msg && (
        <div
          className={`rounded-md border border-line px-3 py-2 text-[13px] ${msg.ok ? 'text-success' : 'text-danger'}`}
        >
          {msg.text}
        </div>
      )}

      {form && (
        <RecordForm
          s={s}
          ui={ui}
          customs={customs}
          row={form.row}
          prefill={form.prefill}
          parent={parent}
          onClose={() => setForm(null)}
          onSaved={(id) => {
            setForm(null);
            refresh();
            if (id) setSelected(id);
          }}
          setCustom={setCustom}
        />
      )}

      <RefLabels fields={cols.flatMap((c) => (c.field ? [c.field] : []))} ui={ui}>
        {(labels) =>
          layout === 'kanban' && groupBy ? (
            <Kanban
              rows={shown}
              cols={cols}
              s={s}
              group={groupBy}
              labels={labels}
              ui={ui}
              selected={selected}
              onSelect={setSelected}
              onEdit={(r) => (canEdit ? setForm({ row: r }) : undefined)}
              order={view?.lanes ?? EMPTY_LANES}
              onOrder={(lanes) => void saveColumns({ lanes })}
              onMove={
                groupBy.kind === 'custom' ||
                (!groupBy.field?.readonly && !groupBy.field?.createOnly && (s.update || s.io))
                  ? (r, value) => void update(r, groupBy, value)
                  : undefined
              }
            />
          ) : layout === 'cards' ? (
            <Cards
              rows={shown}
              cols={cols}
              s={s}
              labels={labels}
              ui={ui}
              selected={selected}
              onSelect={setSelected}
              onEdit={(r) => (canEdit ? setForm({ row: r }) : undefined)}
            />
          ) : (
            <Grid
              rows={shown}
              cols={cols}
              s={s}
              labels={labels}
              ui={ui}
              selected={selected}
              onSelect={setSelected}
              onEdit={canEdit ? (r) => setForm({ row: r }) : undefined}
              onCell={(r, c, v) => void update(r, c, v)}
              widths={view?.widths ?? EMPTY_WIDTHS}
              onColumns={(x) => void saveColumns(x)}
              onHide={(key) => void hideColumn(key)}
              onAddRow={(s.create || s.io) && !only ? (text) => void addRow(text) : undefined}
              addByForm={Boolean(s.fields.find((f) => f.key === s.display)?.readonly)}
              styles={view?.styles ?? EMPTY_STYLES}
              onOpenItem={onOpenItem}
              expandRow={expandRow}
              onStatusOptions={async (c, options) => {
                // Built-in statuses: the company's names and colours, kept with the screen's view.
                if (c.kind === 'field') {
                  // Only this field (the server merges), and errors reach the picker.
                  await command('ui.setColumns', {
                    view: s.name,
                    labels: {
                      [c.key]: Object.fromEntries(
                        options.map((o) => [
                          o.value,
                          {
                            he: o.label.he || o.label.en,
                            en: o.label.en || o.label.he,
                            ...(o.color ? { color: o.color } : {}),
                          },
                        ]),
                      ),
                    },
                  });
                  await qc.invalidateQueries({ queryKey: ['ui-views'] });
                  return;
                }
                await command('ui.setStatusOptions', {
                  entity: s.name,
                  key: c.key,
                  options: options.map((o) => ({
                    value: o.value,
                    label: { he: o.label.he || o.label.en, en: o.label.en || o.label.he },
                    ...(o.color ? { color: o.color } : {}),
                  })),
                });
                await qc.invalidateQueries({ queryKey: ['ui-fields'] });
              }}
              addColumn={
                <AddColumn
                  s={s}
                  extra={extra}
                  hidden={hidden}
                  shown={shownKeys}
                  customs={customs}
                  canAdd={Boolean(s.custom || s.io)}
                />
              }
              loading={rows.isLoading}
            />
          )
        }
      </RefLabels>

      {selectedRow && depth === 0 && <FilePreview s={s} row={selectedRow} />}

      {/* Sub-forms of the selected record (Priority's lower screens), down to grandchildren. */}
      {selectedRow && shownChildren.length > 0 && depth < 10 && (
        <SubScreens
          key={selectedRow.id}
          items={shownChildren}
          ui={ui}
          sources={sources}
          parentRow={selectedRow}
          parentSource={s}
          depth={depth}
          view={view}
          trail={[
            ...trail,
            {
              label: loc(s.label, lang),
              title: String(selectedRow[s.display] ?? ''),
            },
          ]}
        />
      )}
    </div>
  );
}

/**
 * Priority's sub-levels: the screens of records that belong to the selected row, as tabs with
 * how many rows each has. The company picks which show and in what order (ui.setChildren); a
 * selected row in a sub-screen opens its own sub-screens below, and so on down.
 */
function SubScreens({
  items,
  ui,
  sources,
  parentRow,
  parentSource,
  depth,
  view,
  trail,
}: {
  items: { source: Source; field: string }[];
  ui: UiModules | undefined;
  sources: Source[];
  parentRow: Row;
  parentSource: Source;
  depth: number;
  view: ViewRow | undefined;
  trail: Crumb[];
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const keyOf = (c: { source: Source; field: string }) => `${c.source.name}.${c.field}`;
  const order = view?.child_order ?? [];
  const hidden = new Set(view?.child_hidden ?? []);
  const arranged = [...items].sort((a, b) => {
    const ia = order.indexOf(keyOf(a));
    const ib = order.indexOf(keyOf(b));
    return (ia < 0 ? 1e6 : ia) - (ib < 0 ? 1e6 : ib);
  });
  const shown = arranged.filter((c) => !hidden.has(keyOf(c)));
  const counts = useQueries({
    queries: shown.map((c) => ({
      queryKey: ['entity', c.source.name, 'count', c.field, parentRow.id],
      queryFn: async () =>
        c.source.io
          ? (await c.source.io.list(parentRow.id)).length
          : (
              await read<{ count: number }>(c.source.listPath, {
                parentField: c.field,
                parentId: parentRow.id,
                count: '1',
              })
            ).count,
      staleTime: 15_000,
    })),
  });
  // The open tab by key, so a saved or changed arrangement doesn't switch it.
  const [tab, setTab] = useState<string | null>(null);
  const [arrange, setArrange] = useState<DOMRect | null>(null);
  const active = shown.find((c) => keyOf(c) === tab) ?? shown[0];
  const label = (c: { source: Source; field: string }) =>
    loc(c.source.fields.find((f) => f.key === c.field)?.childLabel ?? c.source.plural, lang);
  const save = async (nextOrder: string[], nextHidden: string[]) => {
    await command('ui.setChildren', {
      view: parentSource.name,
      order: nextOrder,
      hidden: nextHidden,
    });
    await qc.invalidateQueries({ queryKey: ['ui-views'] });
  };
  return (
    <div className={`flex flex-col gap-2 ${depth === 0 ? 'mt-2' : ''}`}>
      <div className="flex items-end gap-x-4 border-b border-line">
        <div role="tablist" className="flex min-w-0 flex-1 flex-wrap gap-x-4 gap-y-1">
          {shown.map((c, i) => {
            const n = counts[i]?.data;
            return (
              <button
                key={keyOf(c)}
                type="button"
                role="tab"
                aria-selected={c === active}
                onClick={() => setTab(keyOf(c))}
                className={`-mb-px flex items-center gap-1.5 border-b-2 pb-1.5 text-[13px] ${c === active ? 'border-fg font-medium' : 'border-transparent text-muted hover:text-fg'} ${n === 0 && c !== active ? 'opacity-60' : ''}`}
              >
                {label(c)}
                {typeof n === 'number' && (
                  <span
                    className={`rounded-full px-1.5 text-[11px] tabular-nums ${n ? 'bg-secondary text-fg' : 'text-subtle'}`}
                  >
                    {n}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          aria-label={t('sub.arrange')}
          title={t('sub.arrange')}
          onClick={(e) => setArrange(e.currentTarget.getBoundingClientRect())}
          className="mb-1 grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
        >
          <Settings2 size={15} />
        </button>
      </div>
      {arrange && (
        <ArrangeChildren
          anchor={arrange}
          items={arranged.map((c) => ({ key: keyOf(c), label: label(c) }))}
          hidden={hidden}
          onSave={async (o, h) => {
            await save(o, h);
            setArrange(null);
            setTab(null);
          }}
          onClose={() => setArrange(null)}
        />
      )}
      {active ? (
        <Screen
          key={keyOf(active)}
          s={active.source}
          ui={ui}
          sources={sources}
          depth={depth + 1}
          trail={trail}
          parent={{
            field: active.field,
            id: parentRow.id,
            title: String(parentRow[parentSource.display] ?? ''),
            entityLabel: loc(parentSource.label, lang),
          }}
        />
      ) : (
        <div className="py-6 text-center text-[13px] text-muted">{t('sub.allHidden')}</div>
      )}
    </div>
  );
}

/** Which sub-screens show and in what order: tick to show, arrows to move. */
function ArrangeChildren({
  anchor,
  items,
  hidden,
  onSave,
  onClose,
}: {
  anchor: DOMRect;
  items: { key: string; label: string }[];
  hidden: Set<string>;
  onSave: (order: string[], hidden: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [list, setList] = useState(items);
  const [off, setOff] = useState<Set<string>>(new Set(hidden));
  const [err, setErr] = useState('');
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
  const move = (i: number, d: -1 | 1) =>
    setList((l) => {
      const j = i + d;
      if (j < 0 || j >= l.length) return l;
      const n = [...l];
      [n[i], n[j]] = [n[j] as (typeof n)[number], n[i] as (typeof n)[number]];
      return n;
    });
  const width = 280;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.right - width));
  return createPortal(
    <div
      ref={box}
      className="fixed z-50 max-h-[70vh] overflow-auto rounded-xl border border-line bg-panel p-2 text-[13px] shadow-2xl"
      style={{ top: Math.min(window.innerHeight - 120, anchor.bottom + 4), left, width }}
    >
      <div className="px-2 pt-1 pb-2 text-[12px] text-muted">{t('sub.arrangeHint')}</div>
      {list.map((c, i) => (
        <div key={c.key} className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-hover">
          <input
            type="checkbox"
            className="accent-brand"
            checked={!off.has(c.key)}
            onChange={(e) =>
              setOff((s) => {
                const n = new Set(s);
                if (e.target.checked) n.delete(c.key);
                else n.add(c.key);
                return n;
              })
            }
          />
          <span className="min-w-0 flex-1 truncate">{c.label}</span>
          <button
            type="button"
            aria-label={t('sub.up')}
            disabled={i === 0}
            className="text-muted hover:text-fg disabled:opacity-30"
            onClick={() => move(i, -1)}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            aria-label={t('sub.down')}
            disabled={i === list.length - 1}
            className="text-muted hover:text-fg disabled:opacity-30"
            onClick={() => move(i, 1)}
          >
            <ChevronDown size={14} />
          </button>
        </div>
      ))}
      <div className="mt-2 flex items-center gap-2 border-t border-line px-2 pt-2">
        <button
          type="button"
          className="h-8 rounded-md bg-brand px-3 font-medium text-white"
          onClick={() =>
            void onSave(
              list.map((c) => c.key),
              [...off],
            ).catch((e: Error) => setErr(e.message))
          }
        >
          {t('sub.save')}
        </button>
        <button type="button" className="h-8 px-2 text-muted hover:text-fg" onClick={onClose}>
          {t('grid.cancel')}
        </button>
        {err && <span className="text-[11px] text-danger">{err}</span>}
      </div>
    </div>,
    document.body,
  );
}

/** A value as shown in a cell, card or kanban card. */
function Value({
  c,
  v,
  labels,
  ui,
  style,
}: {
  c: Col;
  v: unknown;
  labels: Map<string, string>;
  ui: UiModules | undefined;
  /** Status columns: the whole cell coloured (fill) or a pill. */
  style?: 'fill' | 'pill' | undefined;
}) {
  const { i18n } = useTranslation();
  const cell = useCell(ui);
  if (c.field?.type === 'status' && v !== null && v !== undefined && v !== '') {
    const o = c.field.options?.find((x) => x.value === v) as StatusOption | undefined;
    return (
      <StatusChip
        label={o ? loc(o.label, i18n.language) : String(v)}
        hex={hexOf(o, v) as string}
        style={style ?? 'pill'}
      />
    );
  }
  if (c.field) return <>{cell(c.field, v, labels)}</>;
  const f = c.custom as CustomField;
  if (v === null || v === undefined || v === '') return null;
  if (f.type === 'people') return <PersonName id={String(v)} />;
  if (f.type === 'status') {
    const o = f.options.find((x) => x.value === v) as StatusOption | undefined;
    return (
      <StatusChip
        label={o ? loc(o.label, i18n.language) : String(v)}
        hex={hexOf(o, v) as string}
        style={style ?? 'pill'}
      />
    );
  }
  if (f.type === 'checkbox') return <>{v ? '✓' : ''}</>;
  if (f.type === 'rating') return <span className="text-amber-500">{'★'.repeat(Number(v))}</span>;
  if (f.type === 'number' || f.type === 'money')
    return (
      <bdi className="tabular-nums">
        {Number(v).toLocaleString(
          undefined,
          f.type === 'money'
            ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
            : { maximumFractionDigits: 4 },
        )}
      </bdi>
    );
  if (f.type === 'url')
    return (
      <a className="text-brand underline" href={String(v)} target="_blank" rel="noreferrer">
        <bdi>{String(v)}</bdi>
      </a>
    );
  return <bdi>{String(v)}</bdi>;
}

/** A People column's value: the employee's name. */
function PersonName({ id }: { id: string }) {
  const people = useEmployees();
  return <>{people.data?.find((p) => p.id === id)?.name ?? ''}</>;
}

/** Pick an employee for a People column. */
function PersonSelect({
  value,
  onDone,
  autoFocus = true,
}: {
  value: string;
  onDone: (v: string) => void;
  autoFocus?: boolean;
}) {
  const people = useEmployees();
  return (
    <select
      autoFocus={autoFocus}
      className={`${input} h-7 w-full`}
      value={value}
      onChange={(e) => onDone(e.target.value)}
      onBlur={() => onDone(value)}
    >
      <option value="">—</option>
      {(people.data ?? []).map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

/** A built-in field edited inline like an added column (Studio tables). */
const asCustom = (f: SField): CustomField => ({
  entity: '',
  key: f.key,
  type:
    f.type === 'bool'
      ? 'checkbox'
      : f.type === 'ref'
        ? 'text'
        : (f.type as Exclude<SField['type'], 'bool' | 'ref'>),
  label: f.label,
  options: (f.options ?? []).map((o) => ({ value: o.value, label: o.label })),
});

/** Inline editor for an added column (monday-style: click the cell, change, done). */
function InlineEdit({
  f,
  value,
  onDone,
}: {
  f: CustomField;
  value: unknown;
  onDone: (v: unknown | undefined) => void;
}) {
  const { i18n } = useTranslation();
  const [v, setV] = useState(value === null || value === undefined ? '' : String(value));
  const before = value === null || value === undefined ? '' : String(value);
  const finish = () => onDone(v === before ? undefined : v === '' ? null : v);
  if (f.type === 'people')
    return <PersonSelect value={v} onDone={(x) => onDone(x === before ? undefined : x || null)} />;
  if (f.type === 'status')
    return (
      <select
        autoFocus
        className={`${input} h-7 w-full`}
        value={v}
        onChange={(e) => onDone(e.target.value === before ? undefined : e.target.value || null)}
        onBlur={() => onDone(undefined)}
      >
        <option value="">—</option>
        {f.options.map((o) => (
          <option key={o.value} value={o.value}>
            {loc(o.label, i18n.language)}
          </option>
        ))}
      </select>
    );
  if (f.type === 'checkbox')
    return (
      <input
        autoFocus
        type="checkbox"
        checked={value === true}
        onChange={(e) => onDone(e.target.checked)}
        onBlur={() => onDone(undefined)}
      />
    );
  if (f.type === 'rating')
    return (
      <span className="flex gap-0.5" onMouseLeave={() => onDone(undefined)}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} type="button" className="text-amber-500" onClick={() => onDone(n)}>
            {n <= Number(v || 0) ? '★' : '☆'}
          </button>
        ))}
      </span>
    );
  return (
    <input
      autoFocus
      type={f.type === 'date' ? 'date' : 'text'}
      dir={['email', 'phone', 'number', 'money', 'url'].includes(f.type) ? 'ltr' : undefined}
      className={`${input} h-7 w-full`}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={finish}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish();
        if (e.key === 'Escape') onDone(undefined);
      }}
    />
  );
}

interface ViewProps {
  rows: Row[];
  cols: Col[];
  s: Source;
  labels: Map<string, string>;
  ui: UiModules | undefined;
  selected: string | null;
  onSelect: (id: string) => void;
}

function Grid({
  rows,
  cols,
  s,
  labels,
  ui,
  selected,
  onSelect,
  onEdit,
  onCell,
  addColumn,
  loading,
  widths,
  onColumns,
  onHide,
  onAddRow,
  addByForm,
  styles,
  onStatusOptions,
  onOpenItem,
  expandRow,
}: ViewProps & {
  onEdit: ((r: Row) => void) | undefined;
  onCell: (r: Row, c: Col, v: unknown) => void;
  addColumn: ReactNode;
  loading: boolean;
  /** Saved column widths (pixels). */
  widths: Record<string, number>;
  /** Saves the column order (first column stays first) or widths. */
  onColumns: (x: {
    order?: string[];
    widths?: Record<string, number>;
    styles?: Record<string, 'fill' | 'pill'>;
  }) => void;
  /** Hides a column (not the record's name). */
  onHide: ((key: string) => void) | undefined;
  /** monday-style last row: type a name and press Enter to add a record. */
  onAddRow: ((text: string) => void) | undefined;
  /** The record's name is given by the system (document numbers): the last row opens the form. */
  addByForm: boolean;
  /** Status columns: fill (default) or pill. Changing it saves for the company. */
  styles: Record<string, 'fill' | 'pill'>;
  /** Saves the labels of an added status column. */
  onStatusOptions: (c: Col, options: StatusOption[]) => Promise<void>;
  onOpenItem?: ((r: Row) => void) | undefined;
  expandRow?: ((r: Row) => ReactNode) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const drill = useDrill();
  const [editing, setEditing] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setExpanded((x) => {
      const n = new Set(x);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const [filters, setFilters] = useState<Record<string, ColFilter>>({});
  const [sort, setSort] = useState<Sort | null>(null);
  const [w, setW] = useState<Record<string, number>>(widths);
  const [resizing, setResizing] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [picker, setPicker] = useState<{ row: Row; col: Col; rect: DOMRect } | null>(null);
  useEffect(() => setW(widths), [widths]);
  const isStatus = (c: Col) => (c.field?.type ?? c.custom?.type) === 'status';
  const styleOf = (c: Col) => styles[c.key] ?? 'fill';
  /** Can this person change this status here (added columns, editable fields)? */
  const canSet = (c: Col) =>
    c.kind === 'custom' ||
    (Boolean(c.field) &&
      !c.field?.readonly &&
      !c.field?.createOnly &&
      (Boolean(s.io) || Boolean(s.update)));

  const kindOf = (c: Col): ColKind => {
    const ty = c.field?.type ?? c.custom?.type;
    return ty === 'number' || ty === 'money' || ty === 'rating'
      ? 'number'
      : ty === 'date'
        ? 'date'
        : 'text';
  };
  /** What a cell shows, as text (the filter checklist and A→Z sort use it). */
  const textOf = (r: Row, c: Col): string => {
    const v = valueOf(r, c);
    if (v === null || v === undefined || v === '') return '';
    const ty = c.field?.type ?? c.custom?.type;
    if (ty === 'status') {
      const opts = c.field?.options ?? c.custom?.options ?? [];
      const o = opts.find((x) => x.value === v);
      return o ? loc(o.label, lang) : String(v);
    }
    if (ty === 'ref') return labels.get(String(v)) ?? String(v);
    if (ty === 'bool' || ty === 'checkbox') return v ? '✓' : '';
    if (ty === 'date' && typeof v === 'string')
      return v.slice(0, 10).split('-').reverse().join('/');
    return String(v);
  };
  const access: ColAccess[] = cols.map((c) => ({
    key: c.key,
    kind: kindOf(c),
    raw: (r) => valueOf(r as Row, c),
    text: (r) => textOf(r as Row, c),
  }));
  const view = applyTools(rows, access, filters, sort);
  const anyFilter = Object.values(filters).some(isActive);

  // Priority: arrow keys move between rows of the list; Enter opens the record.
  const move = (delta: number) => {
    const i = view.findIndex((r) => r.id === selected);
    const next = view[Math.max(0, Math.min(view.length - 1, i + delta))];
    if (next) onSelect(next.id);
  };

  // Excel-style resize: drag the header's edge; double-click it to fit the content again.
  const startResize = (ev: React.PointerEvent, key: string) => {
    ev.preventDefault();
    ev.stopPropagation();
    const th = (ev.currentTarget as HTMLElement).parentElement as HTMLElement;
    const startX = ev.clientX;
    const startW = th.getBoundingClientRect().width;
    const rtl = getComputedStyle(th).direction === 'rtl';
    let latest = w;
    setResizing(true);
    const onMove = (e: PointerEvent) => {
      const delta = rtl ? startX - e.clientX : e.clientX - startX;
      latest = { ...latest, [key]: Math.round(Math.min(1200, Math.max(48, startW + delta))) };
      setW(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setResizing(false);
      onColumns({ widths: latest });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const fit = (key: string) => {
    const next = Object.fromEntries(Object.entries(w).filter(([k]) => k !== key));
    setW(next);
    onColumns({ widths: next });
  };
  // monday-style reorder: drag a header onto another; the first column (the key) stays first.
  const drop = (target: string) => {
    if (!dragKey || dragKey === target) return;
    const keys = cols.map((c) => c.key);
    const from = keys.indexOf(dragKey);
    let to = keys.indexOf(target);
    if (from <= 0 || to < 0) return;
    if (to === 0) to = 1;
    keys.splice(from, 1);
    keys.splice(to, 0, dragKey);
    onColumns({ order: keys });
  };
  const sized = (key: string) =>
    w[key] ? { width: w[key], minWidth: w[key], maxWidth: w[key] } : undefined;
  const clip = (key: string) => (w[key] ? { maxWidth: (w[key] as number) - 24 } : undefined);

  return (
    <div className="grid gap-1.5">
      {rows.length >= 1000 && <div className="text-[12px] text-muted">{t('grid.capped')}</div>}
      {anyFilter && (
        <div className="flex items-center gap-2 text-[12px] text-muted">
          <ListFilter size={12} />
          {t('grid.filtered', { n: view.length, total: rows.length })}
          <button type="button" className="text-brand" onClick={() => setFilters({})}>
            {t('grid.clearAll')}
          </button>
        </div>
      )}
      <div
        className="overflow-x-auto rounded-lg border border-line bg-panel outline-none focus-visible:ring-1 focus-visible:ring-ring"
        tabIndex={0}
        onKeyDown={(ev) => {
          if ((ev.target as HTMLElement).tagName !== 'DIV') return;
          if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            move(1);
          } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            move(-1);
          } else if (ev.key === 'Enter' && onEdit) {
            const r = view.find((x) => x.id === selected);
            if (r) onEdit(r);
          }
        }}
      >
        <table className={`w-full border-collapse text-[13px] ${resizing ? 'select-none' : ''}`}>
          <thead>
            <tr>
              {onEdit && <th className="w-8 border-b border-line" />}
              {cols.map((c, j) => {
                const rename = s.io?.renameColumn;
                const doRename =
                  rename && c.field
                    ? () => {
                        const name = window.prompt(t('scr.renameColumn'), loc(c.label, lang));
                        if (name?.trim())
                          // Only the language on screen changes; the other keeps its name.
                          void rename(c.key, {
                            ...c.label,
                            [lang === 'he' ? 'he' : 'en']: name.trim(),
                          });
                      }
                    : undefined;
                return (
                  <th
                    key={c.key}
                    style={sized(c.key)}
                    draggable={j > 0 && !resizing}
                    title={j > 0 ? t('grid.drag') : undefined}
                    onDragStart={(e) => {
                      setDragKey(c.key);
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => {
                      setDragKey(null);
                      setOverKey(null);
                    }}
                    onDragOver={(e) => {
                      if (!dragKey) return;
                      e.preventDefault();
                      setOverKey(c.key);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      drop(c.key);
                      setDragKey(null);
                      setOverKey(null);
                    }}
                    onDoubleClick={doRename}
                    className={`group/th relative whitespace-nowrap border-b border-e border-line px-3 py-2 text-start text-xs font-medium ${j > 0 ? 'cursor-grab active:cursor-grabbing' : ''} ${dragKey === c.key ? 'opacity-40' : ''} ${overKey === c.key && dragKey !== c.key ? 'bg-hover shadow-[inset_-2px_0_0_var(--color-brand),inset_2px_0_0_var(--color-brand)]' : ''}`}
                  >
                    <div className="flex items-center gap-1">
                      <span className="min-w-0 flex-1 truncate" style={clip(c.key)}>
                        {loc(c.label, lang)}
                      </span>
                      {sort?.key === c.key && (
                        <span className="text-brand">{sort.dir === 'asc' ? '↑' : '↓'}</span>
                      )}
                      <ColumnMenu
                        label={loc(c.label, lang)}
                        kind={kindOf(c)}
                        values={applyTools(
                          rows,
                          access,
                          Object.fromEntries(Object.entries(filters).filter(([k]) => k !== c.key)),
                          null,
                        ).map((r) => textOf(r, c))}
                        filter={filters[c.key]}
                        sort={sort?.key === c.key ? sort.dir : null}
                        onSort={(dir) => setSort(dir ? { key: c.key, dir } : null)}
                        onFilter={(f) =>
                          setFilters((fs) => {
                            const next = Object.fromEntries(
                              Object.entries(fs).filter(([k]) => k !== c.key),
                            );
                            if (f) next[c.key] = f;
                            return next;
                          })
                        }
                        onRename={doRename}
                        onHide={j > 0 && onHide ? () => onHide(c.key) : undefined}
                        statusStyle={isStatus(c) ? styleOf(c) : undefined}
                        onStatusStyle={(st) => onColumns({ styles: { ...styles, [c.key]: st } })}
                      />
                    </div>
                    {/* The edge: drag to resize (like Excel), double-click to fit. */}
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      title={t('grid.resize')}
                      onPointerDown={(e) => startResize(e, c.key)}
                      onMouseDown={(e) => e.preventDefault()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        fit(c.key);
                      }}
                      className="absolute inset-y-0 end-[-3px] z-10 w-[6px] cursor-col-resize hover:bg-brand/40"
                    />
                  </th>
                );
              })}
              {/* monday-style: a narrow last column whose "+" adds a column of a chosen type. */}
              <th className="w-10 border-b border-line p-0 text-center">{addColumn}</th>
            </tr>
          </thead>
          <tbody>
            {view.map((r) => (
              <Fragment key={r.id}>
                <tr
                  onClick={() => onSelect(r.id)}
                  className={`group cursor-default ${selected === r.id ? 'bg-secondary' : 'hover:bg-hover'}`}
                >
                  {onEdit && (
                    <td className="w-8 border-b border-line text-center">
                      <button
                        type="button"
                        aria-label={t('mod.edit')}
                        className="text-subtle opacity-0 group-hover:opacity-100 hover:text-fg"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onEdit(r);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                    </td>
                  )}
                  {cols.map((c, j) => {
                    const id = `${r.id}.${c.key}`;
                    return (
                      <td
                        key={c.key}
                        style={sized(c.key)}
                        className={`whitespace-nowrap border-b border-e border-line ${isStatus(c) && styleOf(c) === 'fill' ? 'p-0' : 'px-3 py-1.5'} ${isStatus(c) && canSet(c) ? 'cursor-pointer' : ''} ${j === 0 ? 'font-medium' : ''}`}
                        title={
                          c.field?.type === 'ref' && valueOf(r, c) ? t('grid.drillHint') : undefined
                        }
                        onDoubleClick={() => {
                          const v = valueOf(r, c);
                          // Drill-down: a value that points at a record opens that record.
                          if (c.field?.type === 'ref' && c.field.ref && v)
                            drill({ kind: 'record', source: c.field.ref, id: String(v) });
                          else if (j === 0 && onEdit) onEdit(r);
                        }}
                        onClick={(ev) => {
                          if (isStatus(c)) {
                            if (!canSet(c)) return;
                            ev.stopPropagation();
                            onSelect(r.id);
                            setPicker({
                              row: r,
                              col: c,
                              rect: (ev.currentTarget as HTMLElement).getBoundingClientRect(),
                            });
                            return;
                          }
                          if (c.kind === 'custom' || (s.io && c.field && !c.field.readonly)) {
                            ev.stopPropagation();
                            onSelect(r.id);
                            setEditing(id);
                          }
                        }}
                      >
                        {editing === id && (c.custom ?? (s.io && c.field)) ? (
                          <InlineEdit
                            f={c.custom ?? asCustom(c.field as SField)}
                            value={valueOf(r, c)}
                            onDone={(v) => {
                              setEditing(null);
                              if (v !== undefined) onCell(r, c, v);
                            }}
                          />
                        ) : isStatus(c) && styleOf(c) === 'fill' ? (
                          <Value c={c} v={valueOf(r, c)} labels={labels} ui={ui} style="fill" />
                        ) : j === 0 && (expandRow || onOpenItem) ? (
                          // monday's item cell: open sub-items, the name, and the updates icon.
                          <div className="flex items-center gap-1.5" style={clip(c.key)}>
                            {expandRow && (
                              <button
                                type="button"
                                aria-label={t('board.subitems')}
                                className="shrink-0 text-subtle hover:text-fg"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  toggle(r.id);
                                }}
                              >
                                {expanded.has(r.id) ? (
                                  <ChevronDown size={14} />
                                ) : lang === 'he' ? (
                                  <ChevronLeft size={14} />
                                ) : (
                                  <ChevronRight size={14} />
                                )}
                              </button>
                            )}
                            <span className="min-w-0 flex-1 overflow-hidden text-ellipsis">
                              <Value c={c} v={valueOf(r, c)} labels={labels} ui={ui} style="pill" />
                            </span>
                            {onOpenItem && (
                              <button
                                type="button"
                                aria-label={t('board.updates')}
                                title={t('board.writeUpdate')}
                                className="shrink-0 text-subtle hover:text-brand"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  onSelect(r.id);
                                  onOpenItem(r);
                                }}
                              >
                                <MessageSquarePlus size={15} />
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="overflow-hidden text-ellipsis" style={clip(c.key)}>
                            <Value c={c} v={valueOf(r, c)} labels={labels} ui={ui} style="pill" />
                          </div>
                        )}
                      </td>
                    );
                  })}
                  <td className="border-b border-line" />
                </tr>
                {expandRow && expanded.has(r.id) && (
                  <tr>
                    <td
                      colSpan={cols.length + (onEdit ? 2 : 1)}
                      className="border-b border-line bg-panel/40 py-2 ps-8 pe-2"
                    >
                      {expandRow(r)}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!view.length && !onAddRow && (
              <tr>
                <td colSpan={cols.length + 2} className="px-3 py-6 text-center text-muted">
                  {loading ? '…' : t('scr.empty', { what: loc(s.plural, lang) })}
                </td>
              </tr>
            )}
            {onAddRow && (
              <tr className="text-muted">
                {onEdit && <td className="w-8" />}
                <td className="border-e border-line px-1.5 py-1" style={sized(cols[0]?.key ?? '')}>
                  {addByForm ? (
                    <button
                      type="button"
                      className="h-7 w-full rounded-md px-1.5 text-start text-[13px] text-subtle hover:bg-hover hover:text-fg"
                      onClick={() => onAddRow('')}
                    >
                      {t('grid.addRow', { what: loc(s.label, lang) })}
                    </button>
                  ) : (
                    <input
                      className="h-7 w-full rounded-md border border-transparent bg-transparent px-1.5 text-[13px] outline-none placeholder:text-subtle hover:border-line focus:border-ring focus:bg-ink"
                      placeholder={t('grid.addRow', { what: loc(s.label, lang) })}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && draft.trim()) {
                          onAddRow(draft.trim());
                          setDraft('');
                        }
                        if (e.key === 'Escape') setDraft('');
                      }}
                    />
                  )}
                </td>
                <td colSpan={cols.length} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {picker && (
        <StatusPicker
          anchor={picker.rect}
          lang={lang}
          value={valueOf(picker.row, picker.col)}
          options={
            (picker.col.custom?.options ?? picker.col.field?.options ?? []) as StatusOption[]
          }
          onPick={(v) => {
            const { row, col } = picker;
            setPicker(null);
            if (v !== (valueOf(row, col) ?? null)) onCell(row, col, v);
          }}
          onSaveOptions={(o) => onStatusOptions(picker.col, o)}
          fixed={picker.col.kind === 'field'}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

function Cards({
  rows,
  cols,
  s,
  labels,
  ui,
  selected,
  onSelect,
  onEdit,
}: ViewProps & { onEdit: (r: Row) => void }) {
  const { t, i18n } = useTranslation();
  if (!rows.length)
    return (
      <div className="rounded-lg border border-dashed border-line p-6 text-center text-[13px] text-muted">
        {t('scr.empty', { what: loc(s.plural, i18n.language) })}
      </div>
    );
  const [title, ...rest] = cols;
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {rows.map((r) => (
        <div
          key={r.id}
          role="button"
          tabIndex={0}
          onClick={() => onSelect(r.id)}
          onDoubleClick={() => onEdit(r)}
          className={`flex flex-col gap-1.5 rounded-lg border p-3 text-[13px] transition-colors ${selected === r.id ? 'border-fg bg-secondary' : 'border-line bg-panel hover:bg-hover'}`}
        >
          <div className="font-medium">
            {title ? <Value c={title} v={valueOf(r, title)} labels={labels} ui={ui} /> : r.id}
          </div>
          {rest.slice(0, 6).map((c) => (
            <div key={c.key} className="flex justify-between gap-2 text-xs">
              <span className="text-muted">{loc(c.label, i18n.language)}</span>
              <span>
                <Value c={c} v={valueOf(r, c)} labels={labels} ui={ui} />
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function Kanban({
  rows,
  cols,
  group,
  labels,
  ui,
  selected,
  onSelect,
  onEdit,
  onMove,
  order,
  onOrder,
}: ViewProps & {
  group: Col;
  onEdit: (r: Row) => void;
  onMove: ((r: Row, value: string | null) => void) | undefined;
  /** The company's lane order ("<group>=<value>"), dragged like Trello. */
  order: string[];
  onOrder: (lanes: string[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const options: { value: string; label: Localized; color?: string }[] =
    group.custom?.options ??
    (group.field?.options ?? []).map((o) => ({
      ...o,
      color: (o as { color?: string }).color ?? STATUS_COLOR[o.value] ?? MEANING[o.value] ?? 'gray',
    }));
  const keyOf = (v: string | null) => `${group.key}=${v ?? ''}`;
  const lanes: { value: string | null; label: Localized; color?: string }[] = [
    ...options,
    ...(group.kind === 'custom' ||
    (!group.field?.required && rows.some((r) => (valueOf(r, group) ?? null) === null))
      ? [{ value: null, label: { he: 'ללא', en: 'None' } }]
      : []),
  ];
  const at = (v: string | null) => {
    const i = order.indexOf(keyOf(v));
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  lanes.sort((a, b) => at(a.value) - at(b.value));
  const [over, setOver] = useState<string | null>(null);
  const [laneDrag, setLaneDrag] = useState<string | null>(null);
  /** Moved cards show in their new lane at once, before the server answers. */
  const [moved, setMoved] = useState<Record<string, string | null>>({});
  const signature = rows.map((r) => `${r.id}:${String(valueOf(r, group) ?? '')}`).join('|');
  useEffect(() => setMoved({}), [signature]);
  const laneOf = (r: Row) =>
    (r.id in moved ? moved[r.id] : (valueOf(r, group) ?? null)) as string | null;
  const [title, ...rest] = cols.filter((c) => c.key !== group.key);
  const CARD = 'application/x-erp4-card';
  const LANE = 'application/x-erp4-lane';
  return (
    <div className="flex gap-3 overflow-x-auto pb-2">
      {lanes.map((lane) => {
        const items = rows.filter((r) => laneOf(r) === lane.value);
        const laneKey = keyOf(lane.value);
        const hex = hexOf(lane as StatusOption, lane.value) as string;
        return (
          <div
            key={laneKey}
            onDragOver={(ev) => {
              const types = ev.dataTransfer.types;
              if (types.includes(LANE) || (onMove && types.includes(CARD))) {
                ev.preventDefault();
                setOver(laneKey);
              }
            }}
            onDragLeave={() => setOver(null)}
            onDrop={(ev) => {
              ev.preventDefault();
              setOver(null);
              const lk = ev.dataTransfer.getData(LANE);
              if (lk) {
                // Trello-style: the dragged lane takes this lane's place.
                setLaneDrag(null);
                if (lk === laneKey) return;
                const keys = lanes.map((l) => keyOf(l.value));
                const from = keys.indexOf(lk);
                const to = keys.indexOf(laneKey);
                if (from < 0 || to < 0) return;
                keys.splice(from, 1);
                keys.splice(to, 0, lk);
                onOrder(keys);
                return;
              }
              const r = rows.find((x) => x.id === ev.dataTransfer.getData(CARD));
              if (r && onMove && laneOf(r) !== lane.value) {
                setMoved((m) => ({ ...m, [r.id]: lane.value }));
                onMove(r, lane.value);
              }
            }}
            className={`flex w-72 shrink-0 flex-col gap-2 rounded-xl border p-2 transition-colors ${laneDrag === laneKey ? 'opacity-40' : ''} ${over === laneKey ? 'border-brand bg-hover' : 'border-line bg-panel/60'}`}
          >
            <div
              draggable
              title={t('scr.dragLane')}
              onDragStart={(ev) => {
                ev.dataTransfer.setData(LANE, laneKey);
                ev.dataTransfer.effectAllowed = 'move';
                setLaneDrag(laneKey);
              }}
              onDragEnd={() => setLaneDrag(null)}
              className="flex cursor-grab items-center justify-between rounded-lg px-2 py-1.5 active:cursor-grabbing"
              style={{ borderTop: `3px solid ${hex}` }}
            >
              <StatusChip label={loc(lane.label, lang)} hex={hex} style="pill" />
              <span className="text-xs text-subtle">{items.length}</span>
            </div>
            {items.map((r) => (
              <div
                key={r.id}
                draggable={Boolean(onMove)}
                onDragStart={(ev) => {
                  ev.stopPropagation();
                  ev.dataTransfer.setData(CARD, r.id);
                  ev.dataTransfer.effectAllowed = 'move';
                }}
                onClick={() => onSelect(r.id)}
                onDoubleClick={() => onEdit(r)}
                className={`rounded-lg border p-2.5 text-[13px] shadow-sm transition-shadow hover:shadow ${onMove ? 'cursor-grab active:cursor-grabbing' : ''} ${selected === r.id ? 'border-fg bg-secondary' : 'border-line bg-panel hover:bg-hover'}`}
              >
                <div className="font-medium">
                  {title ? <Value c={title} v={valueOf(r, title)} labels={labels} ui={ui} /> : r.id}
                </div>
                {rest.slice(0, 3).map((c) => {
                  const v = valueOf(r, c);
                  if (v === null || v === undefined || v === '') return null;
                  return (
                    <div key={c.key} className="mt-1 text-xs text-muted">
                      <Value c={c} v={v} labels={labels} ui={ui} />
                    </div>
                  );
                })}
              </div>
            ))}
            {!items.length && (
              <div className="rounded-lg border border-dashed border-line px-1 py-4 text-center text-xs text-subtle">
                {onMove ? t('scr.dropHere') : '—'}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The narrow "+" column: show a built-in field, or add a new column of a chosen type. */
function AddColumn({
  s,
  extra,
  hidden,
  shown,
  customs,
  canAdd,
}: {
  s: Source;
  extra: string[];
  hidden: string[];
  shown: Set<string>;
  customs: CustomField[];
  /** New columns can be added here (not on read-only lists such as journal lines). */
  canAdd: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  /** Fixed position, so the table's scroll container never clips the menu. */
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [type, setType] = useState<CustomType | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Every column but the record's name can be shown or hidden (hiding never deletes data).
  const optional = [
    ...s.fields.filter((f) => f.key !== s.display).map((f) => ({ key: f.key, label: f.label })),
    ...customs.map((c) => ({ key: c.key, label: c.label })),
  ];
  const close = () => {
    setOpen(false);
    setType(null);
    setName('');
    setErr(null);
  };
  const toggle = async (key: string) => {
    if (shown.has(key)) {
      // Hide: drop it from the extras, and remember it as hidden when it shows by default.
      if (extra.includes(key))
        await command('ui.setView', { view: s.name, fields: extra.filter((k) => k !== key) });
      await command('ui.setHidden', { view: s.name, hidden: [...hidden, key] });
    } else {
      if (hidden.includes(key))
        await command('ui.setHidden', { view: s.name, hidden: hidden.filter((k) => k !== key) });
      if (!extra.includes(key))
        await command('ui.setView', { view: s.name, fields: [...extra, key] });
    }
    await qc.invalidateQueries({ queryKey: ['ui-views'] });
  };
  const create = async () => {
    if (!type || !name.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const label = { he: name.trim(), en: name.trim() };
      if (s.io) await s.io.addColumn(type, label);
      else
        await command('ui.addField', {
          entity: s.name,
          type,
          label,
          ...(type === 'status' ? { options: DEFAULT_STATUS } : {}),
        });
      await qc.invalidateQueries({ queryKey: ['ui-fields'] });
      close();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="relative inline-block">
      <button
        type="button"
        aria-label={t('scr.addColumn')}
        title={t('scr.addColumn')}
        onClick={(ev) => {
          const r = ev.currentTarget.getBoundingClientRect();
          const w = 288;
          const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
          setPos({ top: r.bottom + 4, left });
          setOpen((v) => !v);
        }}
        className="grid h-8 w-8 place-items-center text-muted hover:bg-hover hover:text-fg"
      >
        <Plus size={15} />
      </button>
      {open && <div className="fixed inset-0 z-10" onClick={close} />}
      {open && (
        <div
          style={{ top: pos.top, left: pos.left }}
          className="fixed z-20 max-h-[70vh] w-72 overflow-y-auto rounded-lg border border-line bg-popover p-2 text-start shadow-xl"
        >
          {!type ? (
            <>
              {canAdd && (
                <div className="px-1 pb-1 text-[11px] font-medium text-muted">
                  {t('scr.newColumn')}
                </div>
              )}
              <div className={`grid grid-cols-2 gap-1 ${canAdd ? '' : 'hidden'}`}>
                {/* Studio tables edit people columns in Studio for now. */}
                {TYPES.filter((ty) => !(s.io && ty.type === 'people')).map((ty) => (
                  <button
                    key={ty.type}
                    type="button"
                    onClick={() => {
                      setType(ty.type);
                      setName(lang === 'he' ? ty.he : ty.en);
                    }}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-hover"
                  >
                    <ty.icon size={14} strokeWidth={1.75} className="text-muted" />
                    {lang === 'he' ? ty.he : ty.en}
                  </button>
                ))}
              </div>
              {optional.length > 0 && (
                <>
                  <div className="mt-2 border-t border-line px-1 pb-1 pt-2 text-[11px] font-medium text-muted">
                    {t('scr.showHide')}
                  </div>
                  {optional.map((f) => (
                    <label
                      key={f.key}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[13px] hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={shown.has(f.key)}
                        onChange={() => void toggle(f.key)}
                      />
                      {loc(f.label, lang)}
                    </label>
                  ))}
                </>
              )}
            </>
          ) : (
            <form
              className="flex flex-col gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                void create();
              }}
            >
              <div className="flex items-center justify-between text-[11px] font-medium text-muted">
                {t('scr.columnName')}
                <button type="button" onClick={() => setType(null)} aria-label={t('mod.cancel')}>
                  <X size={13} />
                </button>
              </div>
              <input
                autoFocus
                className={input}
                value={name}
                onChange={(ev) => setName(ev.target.value)}
              />
              {type === 'status' && (
                <div className="text-[11px] text-subtle">{t('scr.statusHint')}</div>
              )}
              {err && <div className="text-xs text-danger">{err}</div>}
              <button type="submit" className={button} disabled={busy || !name.trim()}>
                {t('scr.addColumnGo')}
              </button>
              <div className="text-[11px] text-subtle">{t('scr.columnSaved')}</div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

/** One added column in the record form. */
function CustomInput({
  c,
  value,
  onChange,
}: {
  c: CustomField;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  if (c.type === 'people')
    return (
      <PersonSelect
        autoFocus={false}
        value={String(value ?? '')}
        onDone={(x) => onChange(x || null)}
      />
    );
  if (c.type === 'status' || c.type === 'rating')
    return (
      <select
        className={input}
        aria-label={loc(c.label, lang)}
        value={String(value ?? '')}
        onChange={(ev) =>
          onChange(
            ev.target.value === ''
              ? null
              : c.type === 'rating'
                ? Number(ev.target.value)
                : ev.target.value,
          )
        }
      >
        <option value="">{loc(c.label, lang)}</option>
        {c.type === 'status'
          ? c.options.map((o) => (
              <option key={o.value} value={o.value}>
                {loc(o.label, lang)}
              </option>
            ))
          : [1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {'★'.repeat(n)}
              </option>
            ))}
      </select>
    );
  if (c.type === 'checkbox')
    return (
      <label className="flex h-8 items-center gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={value === true}
          onChange={(ev) => onChange(ev.target.checked)}
        />
        {loc(c.label, lang)}
      </label>
    );
  return (
    <input
      type={c.type === 'date' ? 'date' : 'text'}
      dir={['email', 'phone', 'number', 'money', 'url'].includes(c.type) ? 'ltr' : undefined}
      className={`${input} ${c.type === 'longtext' ? 'w-full' : ''}`}
      placeholder={loc(c.label, lang)}
      title={loc(c.label, lang)}
      value={String(value ?? '')}
      onChange={(ev) => onChange(ev.target.value)}
    />
  );
}

/** Record form: header fields, the company's added columns, and document lines. */
function RecordForm({
  s,
  ui,
  customs,
  row,
  prefill,
  parent,
  onClose,
  onSaved,
  setCustom,
}: {
  s: Source;
  ui: UiModules | undefined;
  customs: CustomField[];
  row: Row | null;
  /** Values to start a new record with (the name typed in the table's last row). */
  prefill?: Record<string, unknown> | undefined;
  parent?: { field: string; id: string } | undefined;
  onClose: () => void;
  onSaved: (id: string | null) => void;
  setCustom: (id: string, values: Record<string, unknown>) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const editable = s.fields.filter(
    (f) =>
      !f.readonly &&
      !(row && f.createOnly) &&
      !(parent && f.key === parent.field) &&
      (row ? Boolean(s.update) || Boolean(s.io) : true),
  );
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    row
      ? Object.fromEntries(s.fields.map((f) => [f.key, row[f.key] ?? undefined]))
      : {
          ...Object.fromEntries(
            s.fields.filter((f) => f.type === 'date' && f.required).map((f) => [f.key, today()]),
          ),
          ...(prefill ?? {}),
        },
  );
  const [custom, setCustomDraft] = useState<Record<string, unknown>>(() => ({
    ...((row?.['custom'] as Record<string, unknown> | undefined) ?? {}),
  }));
  const linesDef = !row ? s.create?.lines : undefined;
  const priced = Boolean(linesDef?.fields.some((f) => f.key === 'itemId'));
  const items = useQuery({
    queryKey: ['entity', 'inv.item', ''],
    queryFn: () => read<Row[]>('/v1/f/inv.item'),
    enabled: priced,
  });
  const priceKey = s.name.startsWith('purch.') ? 'purchase_price' : 'sale_price';
  const [lines, setLines] = useState<Record<string, unknown>[]>(() => (linesDef ? [{}] : []));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const empty = (v: unknown) => v === undefined || v === '' || v === null;
  const missing =
    editable.some((f) => f.required && empty(draft[f.key])) ||
    (linesDef
      ? !lines.length ||
        lines.some((ln) => linesDef.fields.some((f) => f.required && empty(ln[f.key])))
      : false);
  // Whole-number command inputs (terms in days) are sent as numbers.
  const coerce = (f: SField, v: unknown) =>
    f.type === 'number' && f.input && /Days$/.test(f.input) && v !== undefined && v !== ''
      ? Number(v)
      : v;

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const was = (row?.['custom'] as Record<string, unknown> | undefined) ?? {};
      const customOut = Object.fromEntries(
        Object.entries(custom)
          .filter(([k, v]) => (v ?? '') !== (was[k] ?? ''))
          .map(([k, v]) => [k, v === '' || v === undefined ? null : v]),
      );
      const hasCustom = Object.keys(customOut).length > 0;
      if (row) {
        const changed: Record<string, unknown> = {};
        for (const f of editable)
          if (draft[f.key] !== (row[f.key] ?? undefined))
            changed[f.input ?? f.key] = coerce(f, empty(draft[f.key]) ? null : draft[f.key]);
        if (s.io && Object.keys(changed).length) await s.io.update(row.id, changed);
        else if (s.update && (Object.keys(changed).length || (s.custom === 'entity' && hasCustom)))
          await command(s.update.command, {
            id: row.id,
            ...changed,
            ...(s.custom === 'entity' && hasCustom ? { custom: customOut } : {}),
          });
        if (s.custom === 'form' && hasCustom) await setCustom(row.id, customOut);
        onSaved(row.id);
      } else if (s.create || s.io) {
        const body: Record<string, unknown> = {};
        for (const f of editable)
          if (!empty(draft[f.key])) body[f.input ?? f.key] = coerce(f, draft[f.key]);
        if (parent) {
          const pf = s.fields.find((f) => f.key === parent.field);
          body[pf?.input ?? parent.field] = parent.id;
        }
        if (linesDef) body[linesDef.key] = lines;
        if (s.custom === 'entity' && hasCustom) body['custom'] = customOut;
        const r = s.io
          ? await s.io.create(body)
          : await command<{ id?: string; invoiceId?: string }>(s.create?.command ?? '', body);
        const id = r.id ?? (r as { invoiceId?: string }).invoiceId ?? null;
        if (s.custom === 'form' && hasCustom && id) await setCustom(id, customOut);
        onSaved(id);
      }
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3"
      onKeyDown={(ev) => {
        const tag = (ev.target as HTMLElement).tagName;
        if (
          ev.key === 'Enter' &&
          !ev.ctrlKey &&
          !ev.metaKey &&
          tag !== 'TEXTAREA' &&
          tag !== 'BUTTON' &&
          !linesDef
        ) {
          ev.preventDefault();
          if (row || !missing) void save();
        }
      }}
    >
      <div className="flex items-center justify-between text-[13px] font-medium">
        {row
          ? `${t('mod.edit')}: ${String(row[s.display] ?? '')}`
          : `${t('mod.new')} ${loc(s.label, lang)}`}
        <button
          type="button"
          onClick={onClose}
          aria-label={t('mod.cancel')}
          className="text-muted hover:text-fg"
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        {editable.map((f) => (
          <div key={f.key} data-field={f.key} className={f.type === 'longtext' ? 'w-full' : ''}>
            <FieldInput
              f={f}
              ui={ui}
              value={draft[f.key]}
              onChange={(v) => setDraft((d) => ({ ...d, [f.key]: v }))}
            />
          </div>
        ))}
        {customs.map((c) => (
          <CustomInput
            key={c.key}
            c={c}
            value={custom[c.key]}
            onChange={(v) => setCustomDraft((x) => ({ ...x, [c.key]: v }))}
          />
        ))}
      </div>
      {linesDef && (
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-muted">{loc(linesDef.label, lang)}</div>
          {lines.map((ln, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <span className="w-5 text-xs tabular-nums text-subtle">{i + 1}</span>
              {linesDef.fields.map((f) => (
                <FieldInput
                  key={f.key}
                  f={f}
                  ui={ui}
                  value={ln[f.key]}
                  onChange={(v) =>
                    setLines((ls) =>
                      ls.map((x, j) => {
                        if (j !== i) return x;
                        const next = { ...x, [f.key]: v };
                        // Choosing an item fills its list price unless a price was typed.
                        if (
                          f.key === 'itemId' &&
                          (x['unitPrice'] === undefined || x['unitPrice'] === '')
                        ) {
                          const p = items.data?.find((it) => it.id === v)?.[priceKey];
                          if (p !== null && p !== undefined) next['unitPrice'] = String(Number(p));
                        }
                        return next;
                      }),
                    )
                  }
                />
              ))}
              <button
                type="button"
                aria-label={t('scr.removeLine')}
                className="grid h-8 w-8 place-items-center text-muted hover:text-danger"
                onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="flex w-fit items-center gap-1 rounded-md border border-dashed border-line px-2.5 py-1 text-[13px] text-muted hover:bg-hover hover:text-fg"
            onClick={() =>
              setLines((ls) => {
                // A new line keeps the warehouse and tax code of the last one (fast entry).
                const last = ls.at(-1) ?? {};
                const keep = Object.fromEntries(
                  Object.entries(last).filter(([k]) => k === 'warehouseId' || k === 'taxCode'),
                );
                return [...ls, keep];
              })
            }
          >
            <Plus size={13} /> {t('scr.addLine')}
          </button>
        </div>
      )}
      {msg && <div className="text-xs text-danger">{msg}</div>}
      <div className="flex gap-2">
        <button
          type="button"
          className={button}
          disabled={busy || (!row && missing)}
          onClick={() => void save()}
        >
          {row ? t('mod.save') : t('mod.create')}
        </button>
      </div>
    </div>
  );
}
