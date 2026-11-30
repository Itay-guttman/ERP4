import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { command, read } from './finance.ts';
import { Tabs, button, input } from './ui.tsx';
import { Screen, fromEntity, useSources } from './Screen.tsx';
import { SpendTop } from './SpendCapture.tsx';

/** The Spend apps show their stage counts (and AP and Expense a drop zone) above the tables. */
const SPEND = ['proc', 'apinv', 'exp', 'spend'];

/**
 * Module pages generated from the server's module description (GET /v1/ui/modules): one tab per
 * entity with a list, a create form and row editing, plus the module's actions as forms.
 * The same descriptions drive the API and MCP, so what you see here is what agents see.
 */

export type Localized = { he: string; en: string };
export interface FieldDef {
  key: string;
  type:
    | 'text'
    | 'longtext'
    | 'number'
    | 'money'
    | 'date'
    | 'bool'
    | 'status'
    | 'email'
    | 'phone'
    | 'ref';
  label: Localized;
  required?: boolean;
  options?: { value: string; label: Localized }[];
  ref?: string;
  list?: boolean;
  readonly?: boolean;
}
export interface RecordAction {
  key: string;
  label: Localized;
  command: string;
  from: Record<string, string>;
  date?: string;
  rate?: string;
  when?: { field: string; in: string[] };
  fixed?: Record<string, unknown>;
}
export interface EntityDef {
  name: string;
  label: Localized;
  plural: Localized;
  fields: FieldDef[];
  display: string;
  /** Written only by the module's commands (an approvals log, the file archive). */
  readonly?: boolean;
  recordActions?: RecordAction[];
  defaultFields?: string[];
}
interface ActionDef {
  command: string;
  label: Localized;
  fields: FieldDef[];
}
export interface ModuleDef {
  key: string;
  label: Localized;
  summary: Localized;
  entities: EntityDef[];
  actions?: ActionDef[];
}
export interface UiModules {
  modules: ModuleDef[];
  refs: Record<string, { query: string; display: string }>;
}
export type Row = Record<string, unknown> & { id: string };

export function useUiModules() {
  return useQuery({ queryKey: ['ui-modules'], queryFn: () => read<UiModules>('/v1/ui/modules') });
}

export const loc = (l: Localized, lang: string) => (lang === 'he' ? l.he : l.en);

/** Options for a reference field: module entities, or core tables through their query. */
function useRefOptions(target: string | undefined, ui: UiModules | undefined) {
  const { i18n } = useTranslation();
  const entity = ui?.modules.flatMap((m) => m.entities).find((e) => e.name === target);
  const core = target ? ui?.refs[target] : undefined;
  const forms = useQuery({
    queryKey: ['doc-forms'],
    queryFn: () => read<{ name: string; display: string }[]>('/v1/forms'),
    enabled: Boolean(target && !entity && !core),
  });
  const form = !entity && !core ? forms.data?.find((f) => f.name === target) : undefined;
  const q = useQuery({
    queryKey: ['ref', target],
    enabled: Boolean(target && (entity || core || form)),
    queryFn: () =>
      entity
        ? read<Row[]>(`/v1/e/${entity.name}`)
        : core
          ? read<Row[]>(`/v1/queries/${core.query}`)
          : read<Row[]>(`/v1/f/${form?.name}`),
  });
  const show = (r: Row) => {
    const key = entity?.display ?? core?.display ?? form?.display ?? 'id';
    if (key === 'name_he')
      return String((i18n.language === 'he' ? r['name_he'] : r['name_en']) ?? r['name_he'] ?? '');
    if (key === 'doc_no' || key === 'line_no') return `#${String(r[key] ?? '')}`;
    if (key === 'name')
      return String((i18n.language === 'he' ? r['name_he'] : r['name_en']) ?? r['name'] ?? '');
    const extra = r['name_he']
      ? ` · ${String(i18n.language === 'he' ? r['name_he'] : r['name_en'])}`
      : '';
    return `${String(r[key] ?? '')}${extra}`;
  };
  return (q.data ?? []).map((r) => ({ id: r.id, label: show(r) }));
}

export function FieldInput({
  f,
  value,
  onChange,
  ui,
}: {
  f: FieldDef;
  value: unknown;
  onChange: (v: unknown) => void;
  ui: UiModules | undefined;
}) {
  const { i18n } = useTranslation();
  const options = useRefOptions(f.type === 'ref' ? f.ref : undefined, ui);
  const label = loc(f.label, i18n.language) + (f.required ? ' *' : '');
  const v = value === null || value === undefined ? '' : String(value);
  switch (f.type) {
    case 'bool':
      return (
        <label className="flex h-8 items-center gap-2 text-[13px]">
          <input
            type="checkbox"
            checked={value === true}
            onChange={(e) => onChange(e.target.checked)}
          />
          {label}
        </label>
      );
    case 'status':
      return (
        <select
          className={input}
          value={v}
          onChange={(e) => onChange(e.target.value || undefined)}
          aria-label={label}
        >
          <option value="">{label}</option>
          {f.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {loc(o.label, i18n.language)}
            </option>
          ))}
        </select>
      );
    case 'ref':
      return (
        <select
          className={input}
          value={v}
          onChange={(e) => onChange(e.target.value || undefined)}
          aria-label={label}
        >
          <option value="">{label}</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      );
    case 'longtext':
      return (
        <textarea
          className={`${input} h-20 w-full py-1.5`}
          placeholder={label}
          value={v}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      );
    case 'date':
      return (
        <label className="flex items-center gap-2 text-[13px] text-muted">
          {label}
          <input
            type="date"
            className={input}
            value={v}
            onChange={(e) => onChange(e.target.value || undefined)}
          />
        </label>
      );
    default:
      return (
        <input
          className={`${input} ${f.type === 'number' || f.type === 'money' ? 'w-28' : ''}`}
          dir={['email', 'phone', 'number', 'money'].includes(f.type) ? 'ltr' : undefined}
          placeholder={label}
          value={v}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      );
  }
}

/** Renders a value in a list cell. */
export function useCell(ui: UiModules | undefined) {
  const { i18n } = useTranslation();
  return (f: FieldDef, value: unknown, refLabels: Map<string, string>) => {
    if (value === null || value === undefined || value === '') return '';
    if (f.type === 'status') {
      const o = f.options?.find((x) => x.value === value);
      return (
        <span className="rounded bg-secondary px-1.5 py-0.5 text-xs">
          {o ? loc(o.label, i18n.language) : String(value)}
        </span>
      );
    }
    if (f.type === 'bool') return value ? '✓' : '';
    if (f.type === 'ref') return refLabels.get(String(value)) ?? '…';
    if (f.type === 'number' || f.type === 'money')
      return (
        <bdi className="tabular-nums">
          {Number(value).toLocaleString(
            undefined,
            f.type === 'money'
              ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
              : { maximumFractionDigits: 4 },
          )}
        </bdi>
      );
    void ui;
    return <bdi>{String(value)}</bdi>;
  };
}

export function RefLabels({
  fields,
  ui,
  children,
}: {
  fields: FieldDef[];
  ui: UiModules | undefined;
  children: (labels: Map<string, string>) => React.ReactNode;
}) {
  // One hook per reference field, in a stable order.
  const refs = fields.filter((f) => f.type === 'ref');
  const all = refs.map((f) => useRefOptions(f.ref, ui));
  const labels = new Map<string, string>();
  for (const list of all) for (const o of list) labels.set(o.id, o.label);
  return <>{children(labels)}</>;
}

function ActionForm({ a, ui }: { a: ActionDef; ui: UiModules | undefined }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const missing = a.fields.some((f) => f.required && !values[f.key]);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
      <div className="text-[13px] font-medium">{loc(a.label, i18n.language)}</div>
      <div className="flex flex-wrap items-end gap-2">
        {a.fields.map((f) => (
          <FieldInput
            key={f.key}
            f={f}
            ui={ui}
            value={values[f.key]}
            onChange={(v) => setValues({ ...values, [f.key]: v })}
          />
        ))}
        <button
          type="button"
          className={button}
          disabled={busy || missing}
          onClick={() => {
            setBusy(true);
            setMsg(null);
            command<Record<string, unknown>>(a.command, values)
              .then((r) => {
                setMsg(`${t('mod.done')} ${JSON.stringify(r)}`);
                void qc.invalidateQueries();
              })
              .catch((err: Error) => setMsg(err.message))
              .finally(() => setBusy(false));
          }}
        >
          {t('mod.run')}
        </button>
      </div>
      {msg && (
        <div dir="ltr" className="break-all text-xs text-muted">
          {msg}
        </div>
      )}
    </div>
  );
}

export function ModulePage({ moduleKey }: { moduleKey: string }) {
  const { t, i18n } = useTranslation();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const m = ui.data?.modules.find((x) => x.key === moduleKey);
  const tabs = useMemo(
    () =>
      m
        ? ([
            ...m.entities.map((e) => [e.name, loc(e.plural, i18n.language)] as [string, string]),
            ...(m.actions?.length ? [['__actions', t('mod.actions')] as [string, string]] : []),
          ] as [string, string][])
        : [],
    [m, i18n.language, t],
  );
  const [tab, setTab] = useState<string>('');
  if (!m) return <div className="px-8 py-7 text-[13px] text-muted">{t('mod.loading')}</div>;
  const active = tab && tabs.some(([k]) => k === tab) ? tab : (tabs[0]?.[0] ?? '');
  const entity = m.entities.find((e) => e.name === active);
  return (
    <div className="mx-auto max-w-7xl px-8 py-7">
      <h1 className="text-lg font-semibold tracking-tight">{loc(m.label, i18n.language)}</h1>
      <p className="mb-5 text-[13px] text-muted">{loc(m.summary, i18n.language)}</p>
      {SPEND.includes(m.key) && <SpendTop moduleKey={m.key} />}
      <Tabs value={active} onChange={setTab} items={tabs} />
      {entity && <Screen key={entity.name} s={fromEntity(entity)} ui={ui.data} sources={sources} />}
      {active === '__actions' && (
        <div className="flex flex-col gap-3">
          {m.actions?.map((a) => (
            <ActionForm key={a.command} a={a} ui={ui.data} />
          ))}
        </div>
      )}
    </div>
  );
}
