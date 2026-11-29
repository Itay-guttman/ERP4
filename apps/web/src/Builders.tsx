import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MessageKey } from '@erp4/i18n';
import { api } from './api.ts';

/** The most useful column types first (spec 5.5); formula waits for the expression engine. */
// multi_dropdown, tags, person and datetime return once their cell editors exist (T19b).
export const COLUMN_TYPES = [
  'short_text',
  'long_text',
  'integer',
  'decimal',
  'money',
  'percent',
  'status',
  'priority',
  'dropdown',
  'checkbox',
  'date',
  'email',
  'phone',
  'url',
  'rating',
] as const;

const NEEDS_CHOICES = new Set(['status', 'dropdown']);

/** Turns a label into a safe key, falling back to a random one for Hebrew-only labels. */
export function toKey(label: string, prefix = 'col', max = 40): string {
  const k = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, max)
    .replace(/_+$/, '');
  return /^[a-z][a-z0-9_]{1,39}$/.test(k)
    ? k
    : `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
}

function Modal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border border-line bg-panel p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 text-lg font-semibold">{title}</h3>
        {children}
      </div>
    </div>
  );
}

const input =
  'w-full rounded-md border border-line bg-ink px-3 py-2 text-sm outline-none focus:border-ring';

interface FieldDraft {
  he: string;
  en: string;
  type: (typeof COLUMN_TYPES)[number];
  required: boolean;
  choices: string;
}

function fieldSpec(d: FieldDraft) {
  const key = toKey(d.en || d.he);
  const choices = NEEDS_CHOICES.has(d.type)
    ? d.choices
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
        .map((c) => ({ key: toKey(c), he: c, en: c }))
    : undefined;
  return {
    key,
    type: d.type,
    label: { he: d.he || d.en, en: d.en || d.he },
    required: d.required,
    ...(choices ? { options: { choices } } : {}),
  };
}

function FieldForm({ draft, set }: { draft: FieldDraft; set: (d: FieldDraft) => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      <label className="text-sm">
        {t('builder.columnName')}
        <input
          className={input}
          value={draft.he}
          onChange={(e) => set({ ...draft, he: e.target.value })}
          autoFocus
        />
      </label>
      <label className="text-sm">
        {t('builder.columnNameEn')}
        <input
          className={input}
          dir="ltr"
          value={draft.en}
          onChange={(e) => set({ ...draft, en: e.target.value })}
        />
      </label>
      <label className="text-sm">
        {t('builder.type')}
        <select
          className={input}
          value={draft.type}
          onChange={(e) => set({ ...draft, type: e.target.value as FieldDraft['type'] })}
        >
          {COLUMN_TYPES.map((ty) => (
            <option key={ty} value={ty}>
              {t(`type.${ty}` as MessageKey)}
            </option>
          ))}
        </select>
      </label>
      {draft.type !== 'checkbox' && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={draft.required}
            onChange={(e) => set({ ...draft, required: e.target.checked })}
          />
          {t('builder.required')}
        </label>
      )}
      {NEEDS_CHOICES.has(draft.type) && (
        <label className="text-sm">
          {t('builder.choices')}
          <input
            className={input}
            value={draft.choices}
            onChange={(e) => set({ ...draft, choices: e.target.value })}
          />
        </label>
      )}
    </div>
  );
}

function useBuild(onDone: () => void, onClose: () => void) {
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [issues, setIssues] = useState<string[]>([]);
  const run = async (title: string, plan: unknown) => {
    setState('working');
    const r = await api.buildByClick(title, plan);
    if (r.ok) {
      setState('done');
      onDone();
      setTimeout(onClose, 900);
    } else {
      setIssues(r.issues);
      setState('error');
    }
  };
  return { state, issues, run };
}

function Footer({
  state,
  issues,
  onApply,
  onClose,
  canApply,
}: {
  state: string;
  issues: string[];
  onApply: () => void;
  onClose: () => void;
  canApply: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-5 flex flex-col gap-3">
      {state === 'working' && <div className="text-sm text-muted">{t('builder.working')}</div>}
      {state === 'done' && <div className="text-sm text-success">{t('builder.done')}</div>}
      {state === 'error' && (
        <div className="rounded-md bg-red-500/10 p-2 text-sm text-danger">
          {t('builder.rejected')}: {issues.join('; ')}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-sm text-fg">
          {t('builder.cancel')}
        </button>
        <button
          type="button"
          disabled={!canApply || state === 'working'}
          onClick={onApply}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-fg disabled:opacity-40"
        >
          {t('builder.apply')}
        </button>
      </div>
    </div>
  );
}

const emptyField: FieldDraft = { he: '', en: '', type: 'short_text', required: false, choices: '' };

/** "+" on a grid header: add one column to an existing table. */
export function AddColumn({
  entity,
  onClose,
  onDone,
}: {
  entity: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<FieldDraft>(emptyField);
  const b = useBuild(onDone, onClose);
  return (
    <Modal title={t('tables.addColumn')} onClose={onClose}>
      <FieldForm draft={draft} set={setDraft} />
      <Footer
        {...b}
        canApply={Boolean(draft.he || draft.en)}
        onClose={onClose}
        onApply={() =>
          b.run(`Add column ${draft.en || draft.he}`, {
            title: `Add column ${draft.en || draft.he}`,
            operations: [{ op: 'add_field', entity, field: fieldSpec(draft) }],
          })
        }
      />
    </Modal>
  );
}

/** New table (root screen) or sub-screen under a parent form. */
export function AddTable({
  parent,
  onClose,
  onDone,
}: {
  parent?: { entity: string; form: string };
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [he, setHe] = useState('');
  const [en, setEn] = useState('');
  const [first, setFirst] = useState<FieldDraft>({ ...emptyField, he: 'שם', en: 'Name' });
  const b = useBuild(onDone, onClose);
  // 35 chars leaves room for the `_form` suffix on the form key.
  const entity = toKey(en || he, 'tbl', 35);
  const label = { he: he || en, en: en || he };
  const plan = {
    title: `New ${parent ? 'sub-screen' : 'table'} ${label.en}`,
    operations: [
      parent
        ? {
            op: 'add_child_entity',
            parent: parent.entity,
            entity,
            label,
            fields: [fieldSpec(first)],
          }
        : { op: 'add_entity', entity, label, fields: [fieldSpec(first)] },
      {
        op: 'add_form',
        form: `${entity}_form`,
        entity,
        label,
        ...(parent ? { parentForm: parent.form } : {}),
      },
    ],
  };
  return (
    <Modal title={t(parent ? 'tables.addChild' : 'tables.newTable')} onClose={onClose}>
      <div className="flex flex-col gap-3">
        <label className="text-sm">
          {t('builder.tableName')}
          <input className={input} value={he} onChange={(e) => setHe(e.target.value)} autoFocus />
        </label>
        <label className="text-sm">
          {t('builder.columnNameEn')}
          <input className={input} dir="ltr" value={en} onChange={(e) => setEn(e.target.value)} />
        </label>
        <div className="mt-2 border-t border-line pt-3">
          <FieldForm draft={first} set={setFirst} />
        </div>
      </div>
      <Footer
        {...b}
        canApply={Boolean(he || en)}
        onClose={onClose}
        onApply={() => b.run(plan.title, plan)}
      />
    </Modal>
  );
}

/**
 * A new table as in monday.com: just a name, and it starts with four columns you can rename,
 * hide or add to: Name, Status, Owner, Date.
 */
export function quickTablePlan(name: string, parent?: { entity: string; form: string }) {
  const entity = toKey(name, 'tbl', 35);
  const label = { he: name, en: name };
  // monday's four: the item, its owner, status and date.
  const fields = [
    { key: 'name', type: 'short_text', label: { he: 'פריט', en: 'Item' }, required: true },
    { key: 'owner', type: 'short_text', label: { he: 'אחראי', en: 'Owner' }, required: false },
    {
      key: 'status',
      type: 'status',
      label: { he: 'סטטוס', en: 'Status' },
      required: false,
      options: {
        choices: [
          { key: 'todo', he: 'לא התחיל', en: 'Not started', color: 'gray' },
          { key: 'working', he: 'בעבודה', en: 'Working on it', color: 'orange' },
          { key: 'stuck', he: 'תקוע', en: 'Stuck', color: 'red' },
          { key: 'done', he: 'הושלם', en: 'Done', color: 'green' },
        ],
      },
    },
    { key: 'due_date', type: 'date', label: { he: 'תאריך', en: 'Date' }, required: false },
  ];
  return {
    entity,
    title: `New ${parent ? 'sub-screen' : 'table'} ${name}`,
    operations: [
      parent
        ? { op: 'add_child_entity', parent: parent.entity, entity, label, fields }
        : { op: 'add_entity', entity, label, fields },
      {
        op: 'add_form',
        form: `${entity}_form`,
        entity,
        label,
        ...(parent ? { parentForm: parent.form } : {}),
      },
    ],
  };
}
