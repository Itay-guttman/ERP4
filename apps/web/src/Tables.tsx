import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type EntityMeta, type FieldMeta, type FormMeta } from './api.ts';
import { quickTablePlan, toKey } from './Builders.tsx';
import { useUiModules } from './ModulePages.tsx';
import { Screen, type CustomType, type SField, type Source } from './Screen.tsx';

/**
 * Tables and screens built in Studio, on the same screen engine as the modules: master,
 * sub-screens and grandchildren; table, cards and kanban; and a "+" column that adds a real
 * column to the table (a Studio changeset: validated, previewed, applied, reversible).
 */

const label = (lang: string, x: { label_he: string; label_en: string }) =>
  lang === 'he' ? x.label_he : x.label_en;

/** Studio column types as screen field types. */
function fieldOf(f: FieldMeta, parentEntity: string | undefined): SField {
  const l = { he: f.label_he, en: f.label_en };
  if (f.system)
    return {
      key: f.key,
      type: 'ref',
      ref: `studio.${parentEntity ?? ''}`,
      label: l,
      readonly: true,
      list: false,
    };
  const choices = (f.options.choices ?? []).map((c) => ({
    value: c.key,
    label: { he: c.he, en: c.en },
  }));
  const base = { key: f.key, label: l, required: f.required };
  switch (f.type) {
    case 'long_text':
      return { ...base, type: 'longtext' };
    case 'integer':
    case 'decimal':
    case 'percent':
    case 'rating':
    case 'auto_number':
      return { ...base, type: 'number', ...(f.type === 'auto_number' ? { readonly: true } : {}) };
    case 'formula':
    case 'multi_dropdown':
    case 'tags':
    case 'link':
    case 'file':
    case 'person':
    case 'datetime':
    case 'location':
      // Shown, but edited in Studio until these columns get their own editors.
      return { ...base, type: 'text', readonly: true };
    case 'money':
      return { ...base, type: 'money' };
    case 'status':
    case 'priority':
    case 'dropdown':
      return {
        ...base,
        type: 'status',
        options:
          choices.length || f.type !== 'priority'
            ? choices
            : [
                { value: 'low', label: { he: 'נמוכה', en: 'Low' } },
                { value: 'medium', label: { he: 'בינונית', en: 'Medium' } },
                { value: 'high', label: { he: 'גבוהה', en: 'High' } },
                { value: 'critical', label: { he: 'קריטית', en: 'Critical' } },
              ],
      };
    case 'checkbox':
      return { ...base, type: 'bool' };
    case 'date':
      return { ...base, type: 'date' };
    case 'email':
      return { ...base, type: 'email' };
    case 'phone':
      return { ...base, type: 'phone' };
    default:
      return { ...base, type: 'text' };
  }
}

/** Screen column types → Studio column types for "+". */
const STUDIO_TYPE: Record<CustomType, string> = {
  text: 'short_text',
  longtext: 'long_text',
  number: 'decimal',
  money: 'money',
  date: 'date',
  checkbox: 'checkbox',
  status: 'status',
  email: 'email',
  phone: 'phone',
  url: 'url',
  rating: 'rating',
  people: 'person',
};
const STATUS_CHOICES = [
  { key: 'todo', he: 'לא התחיל', en: 'Not started', color: 'gray' },
  { key: 'working', he: 'בעבודה', en: 'Working on it', color: 'orange' },
  { key: 'stuck', he: 'תקוע', en: 'Stuck', color: 'red' },
  { key: 'done', he: 'הושלם', en: 'Done', color: 'green' },
];

export function useStudioSources(
  entities: EntityMeta[] | undefined,
  forms: FormMeta[] | undefined,
) {
  const qc = useQueryClient();
  return useMemo<Source[]>(() => {
    if (!entities || !forms) return [];
    return forms.flatMap((f) => {
      const e = entities.find((x) => x.key === f.entity);
      if (!e) return [];
      const parentEntity = f.parent_form
        ? forms.find((p) => p.key === f.parent_form)?.entity
        : undefined;
      const fields = e.fields.map((x) => fieldOf(x, parentEntity));
      // Whole-number columns travel as numbers.
      const ints = new Set(
        e.fields.filter((x) => ['integer', 'rating'].includes(x.type)).map((x) => x.key),
      );
      const typed = (values: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(values).map(([k, v]) => [
            k,
            ints.has(k) && v !== null && v !== '' && v !== undefined ? Number(v) : v,
          ]),
        );
      const first = e.fields.find((x) => !x.system);
      const name = `studio.${e.key}`;
      const s: Source = {
        name,
        label: { he: f.label_he, en: f.label_en },
        plural: { he: f.label_he, en: f.label_en },
        display: first?.key ?? 'id',
        fields,
        listPath: '',
        custom: false,
        actions: [],
        io: {
          list: (parentId) => api.rows(e.key, parentId),
          create: (values) =>
            api.createRow(e.key, typed(values)).then((r) => ({ id: r.result.id })),
          update: (id, values) => api.updateRow(e.key, id, typed(values)).then(() => undefined),
          addColumn: async (type, l) => {
            const key = toKey(l.en, 'col');
            const r = await api.buildByClick(`Add column ${l.en}`, {
              title: `Add column ${l.en}`,
              operations: [
                {
                  op: 'add_field',
                  entity: e.key,
                  field: {
                    key,
                    type: STUDIO_TYPE[type],
                    label: l,
                    required: false,
                    ...(type === 'status' ? { options: { choices: STATUS_CHOICES } } : {}),
                  },
                },
              ],
            });
            if (!r.ok) throw new Error(r.issues.join('; '));
            await qc.invalidateQueries({ queryKey: ['entities'] });
          },
          renameColumn: async (key, l) => {
            const r = await api.buildByClick(`Rename ${key}`, {
              title: `Rename ${key}`,
              operations: [{ op: 'rename_label', entity: e.key, field: key, label: l }],
            });
            if (!r.ok) throw new Error(r.issues.join('; '));
            await qc.invalidateQueries({ queryKey: ['entities'] });
          },
        },
      };
      return [s];
    });
  }, [entities, forms, qc]);
}

export function Tables({
  openNewTable,
  onNewTableClosed,
}: {
  openNewTable: boolean;
  onNewTableClosed: () => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const ui = useUiModules();
  const entities = useQuery({ queryKey: ['entities'], queryFn: api.entities });
  const forms = useQuery({ queryKey: ['forms'], queryFn: api.forms });
  const sources = useStudioSources(entities.data, forms.data);
  const [active, setActive] = useState<string | null>(null);
  const [newTable, setNewTable] = useState(openNewTable);
  const [tableName, setTableName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setNewTable(openNewTable), [openNewTable]);
  /** monday-style: a name, Enter, and the table exists with four editable columns. */
  const quickCreate = async (name: string, parent?: { entity: string; form: string }) => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr(null);
    const plan = quickTablePlan(name.trim(), parent);
    const { entity: _e, ...body } = plan;
    void _e;
    const r = await api.buildByClick(plan.title, body);
    if (!r.ok) {
      setBusy(false);
      setErr(r.issues.join('; '));
      return;
    }
    // Like a new monday board: a few sample items to see how the table works (edit or delete them).
    if (!parent) {
      const day = (n: number) => {
        const d = new Date(Date.now() + n * 86_400_000);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      };
      const samples: [number, string | null, number][] = [
        [1, 'working', 2],
        [2, 'done', 1],
        [3, null, 5],
      ];
      for (const [n, status, d] of samples)
        await api
          .createRow(plan.entity, {
            name: t('tables.sampleItem', { n }),
            ...(status ? { status } : {}),
            due_date: day(d),
          })
          .catch(() => undefined);
    }
    setBusy(false);
    setTableName('');
    setNewTable(false);
    onNewTableClosed();
    await qc.invalidateQueries({ queryKey: ['entities'] });
    await qc.invalidateQueries({ queryKey: ['forms'] });
    if (!parent) setActive(`${plan.entity}_form`);
  };

  if (entities.error || forms.error) {
    const msg = (entities.error ?? forms.error)?.message;
    return (
      <div className="p-8 text-sm text-danger">
        {msg === 'no-identity' ? t('error.noIdentity') : t('error.generic')}
      </div>
    );
  }
  const roots = forms.data?.filter((f) => !f.parent_form) ?? [];
  const current = roots.find((f) => f.key === active) ?? roots[0];
  const src = current ? sources.find((s) => s.name === `studio.${current.entity}`) : undefined;
  // Every form in the current tree can take a sub-screen.
  const tree = (root: FormMeta | undefined): FormMeta[] =>
    root
      ? [
          root,
          ...(forms.data ?? []).filter((f) => f.parent_form === root.key).flatMap((c) => tree(c)),
        ]
      : [];

  return (
    <div className="flex h-full">
      <div className="w-56 shrink-0 border-e border-line p-3">
        <div className="mb-2 px-2 text-sm font-semibold">{t('tables.title')}</div>
        {roots.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setActive(f.key)}
            className={`block w-full rounded-md px-3 py-1.5 text-start text-sm ${current?.key === f.key ? 'bg-secondary' : 'hover:bg-hover'}`}
          >
            {label(i18n.language, f)}
          </button>
        ))}
        {newTable ? (
          <form
            className="mt-2 flex flex-col gap-1"
            onSubmit={(ev) => {
              ev.preventDefault();
              void quickCreate(tableName);
            }}
          >
            <input
              autoFocus
              className="h-8 rounded-md border border-input bg-ink px-2.5 text-[13px] outline-none focus:border-ring"
              placeholder={t('tables.namePlaceholder')}
              value={tableName}
              disabled={busy}
              onChange={(ev) => setTableName(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  setNewTable(false);
                  onNewTableClosed();
                }
              }}
            />
            <span className="px-1 text-[11px] text-subtle">
              {busy ? '…' : t('tables.quickHint')}
            </span>
            {err && <span className="px-1 text-[11px] text-danger">{err}</span>}
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setNewTable(true)}
            className="mt-2 w-full rounded-md border border-dashed border-line px-3 py-1.5 text-sm text-brand"
          >
            + {t('tables.newTable')}
          </button>
        )}
      </div>
      <div className="min-w-0 flex-1 overflow-auto p-6">
        {current && src ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight">
                {label(i18n.language, current)}
              </h1>
              <select
                className="ms-auto h-8 rounded-md border border-dashed border-line bg-transparent px-2 text-[13px] text-muted"
                value=""
                aria-label={t('tables.addChild')}
                onChange={(ev) => {
                  const f = forms.data?.find((x) => x.key === ev.target.value);
                  const name = f ? window.prompt(t('tables.childName')) : null;
                  if (f && name) void quickCreate(name, { entity: f.entity, form: f.key });
                }}
              >
                <option value="">+ {t('tables.addChild')}</option>
                {tree(current).map((f) => (
                  <option key={f.key} value={f.key}>
                    {t('tables.under', { name: label(i18n.language, f) })}
                  </option>
                ))}
              </select>
            </div>
            <Screen key={src.name} s={src} ui={ui.data} sources={sources} />
          </div>
        ) : (
          <div className="text-sm text-muted">{t('tables.empty')}</div>
        )}
      </div>
    </div>
  );
}
