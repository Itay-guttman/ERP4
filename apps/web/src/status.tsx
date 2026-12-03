import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, Pencil, Plus, X } from 'lucide-react';

/**
 * Status labels: a compact pill (a coloured dot and the label on a light tint of its colour).
 * Click to pick a label; "Edit labels" renames, recolours, adds and removes labels (removing only
 * labels that no record uses).
 */

/**
 * ERP4's status palette. The names are stored with each label, so they never change; only the
 * colours behind them do (muted, modern 500-level tones).
 */
export const STATUS_HEX: Record<string, string> = {
  gray: '#a1a1aa',
  blue: '#3b82f6',
  green: '#10b981',
  yellow: '#eab308',
  orange: '#f59e0b',
  red: '#ef4444',
  purple: '#8b5cf6',
  pink: '#ec4899',
  teal: '#14b8a6',
  navy: '#1e40af',
  brown: '#92400e',
  lime: '#84cc16',
  // More tones for companies that need many labels.
  grass: '#15803d',
  saffron: '#ca8a04',
  sunset: '#f97316',
  peach: '#fdba74',
  berry: '#be123c',
  magenta: '#d946ef',
  bubble: '#f0abfc',
  lavender: '#c4b5fd',
  violet: '#7c3aed',
  indigo: '#6366f1',
  plum: '#7e22ce',
  royal: '#4f46e5',
  sky: '#0ea5e9',
  steel: '#64748b',
  aqua: '#0891b2',
  slate: '#8da2c0',
  smoke: '#71717a',
  graphite: '#3f3f46',
  chocolate: '#78350f',
  rose: '#f43f5e',
  tan: '#c8a67a',
  ice: '#a5b4c4',
  sienna: '#b45309',
  cobalt: '#2563eb',
  sea: '#0f766e',
  lilac: '#a78bfa',
  powder: '#bfdbfe',
  mauve: '#a8a2c4',
  coffee: '#57534e',
  dark_red: '#991b1b',
  sand: '#e7cfa5',
};
export const STATUS_NAMES = Object.keys(STATUS_HEX);
/** Built-in statuses take colours by meaning. */
export const MEANING: Record<string, string> = {
  open: 'blue',
  new: 'blue',
  draft: 'gray',
  partial: 'orange',
  working: 'blue',
  working_on_it: 'blue',
  in_progress: 'blue',
  stuck: 'red',
  blocked: 'red',
  cancelled: 'gray',
  delivered: 'purple',
  received: 'purple',
  invoiced: 'green',
  billed: 'green',
  paid: 'green',
  done: 'green',
  won: 'green',
  lost: 'red',
  qualified: 'teal',
  todo: 'gray',
  review: 'purple',
  planned: 'gray',
  active: 'blue',
  on_hold: 'orange',
  critical: 'navy',
  high: 'purple',
  medium: 'blue',
  low: 'teal',
  // Spend apps: waiting is orange, decided is green or red, done is dark green.
  pending: 'orange',
  submitted: 'orange',
  waiting: 'gray',
  approved: 'teal',
  rejected: 'red',
  duplicate: 'red',
  posted: 'blue',
  ordered: 'blue',
  reimbursed: 'green',
  awarded: 'green',
  declined: 'gray',
  skipped: 'gray',
  closed: 'gray',
};

export interface StatusOption {
  value: string;
  label: { he: string; en: string };
  color?: string | undefined;
}

export const hexOf = (o: StatusOption | undefined, value: unknown) =>
  STATUS_HEX[o?.color ?? MEANING[String(value)] ?? 'gray'] ?? STATUS_HEX['gray'];

/** The pill's background: a light tint of the label colour (works on light and dark). */
export const tint = (hex: string) => `${hex}26`;

/** A status label: a dot in its colour and the label, on a light tint of that colour. */
export function StatusChip({ label, hex }: { label: string; hex: string }) {
  return (
    <span
      className="inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-fg"
      style={{ background: tint(hex) }}
    >
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: hex }} />
      <span className="truncate">{label}</span>
    </span>
  );
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30) || 'label';

/** The label picker that opens from a status cell. */
export function StatusPicker({
  anchor,
  options,
  value,
  lang,
  onPick,
  onSaveOptions,
  fixed = false,
  onClose,
}: {
  anchor: DOMRect;
  options: StatusOption[];
  value: unknown;
  lang: string;
  onPick: (v: string | null) => void;
  /** Present when the labels can be edited (columns the company added). */
  onSaveOptions?: ((o: StatusOption[]) => Promise<void>) | undefined;
  /** Built-in statuses: rename and recolour only (the system acts on their values). */
  fixed?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState<StatusOption[]>(options);
  const [err, setErr] = useState('');
  const [palette, setPalette] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [onClose]);
  const w = 260;
  const left = Math.max(
    8,
    Math.min(window.innerWidth - w - 8, anchor.left + anchor.width / 2 - w / 2),
  );
  const top = Math.min(window.innerHeight - 40, anchor.bottom + 4);
  const label = (o: StatusOption) => (lang === 'he' ? o.label.he : o.label.en);
  const save = async () => {
    setErr('');
    try {
      // Both languages filled (one copies the other), blank labels dropped.
      await onSaveOptions?.(
        draft
          .map((o) => {
            const he = o.label.he.trim();
            const en = o.label.en.trim();
            return { ...o, label: { he: he || en, en: en || he } };
          })
          .filter((o) => o.label.he),
      );
      setEdit(false);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return createPortal(
    <div
      ref={box}
      className="fixed z-50 rounded-xl border border-line bg-panel p-3 text-[13px] text-fg shadow-2xl"
      style={{ top, left, width: w }}
      onClick={(e) => e.stopPropagation()}
    >
      {!edit ? (
        <>
          <div className="grid gap-0.5">
            {options.map((o) => (
              <button
                key={o.value}
                type="button"
                onClick={() => onPick(o.value)}
                className={`flex h-8 items-center justify-between gap-2 rounded-md px-1.5 text-start hover:bg-hover ${value === o.value ? 'bg-secondary' : ''}`}
              >
                <StatusChip label={label(o)} hex={hexOf(o, o.value) as string} />
                {value === o.value && <Check size={14} className="shrink-0 text-muted" />}
              </button>
            ))}
            <button
              type="button"
              onClick={() => onPick(null)}
              className="mt-1 h-8 rounded-md border border-dashed border-line text-muted hover:bg-hover"
            >
              —
            </button>
          </div>
          {onSaveOptions && (
            <button
              type="button"
              onClick={() => setEdit(true)}
              className="mt-3 flex w-full items-center justify-center gap-1.5 border-t border-line pt-2.5 text-[12px] text-muted hover:text-fg"
            >
              <Pencil size={12} /> {t('status.editLabels')}
            </button>
          )}
        </>
      ) : (
        <div className="grid gap-1.5">
          {draft.map((o, i) => {
            const hex = hexOf(o, o.value) as string;
            return (
              <div key={o.value} className="relative">
                {/* The label's colour dot (click to recolour) and its name, edited in place. */}
                <div className="flex h-8 items-center gap-1 rounded-md border border-line ps-1">
                  <button
                    type="button"
                    aria-label={t('status.color')}
                    title={t('status.color')}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded hover:bg-hover"
                    onClick={() => setPalette(palette === i ? null : i)}
                  >
                    <span className="h-3 w-3 rounded-full" style={{ background: hex }} />
                  </button>
                  <input
                    className="h-7 min-w-0 flex-1 bg-transparent px-1 text-[13px] outline-none"
                    value={label(o)}
                    onChange={(e) =>
                      setDraft((d) =>
                        d.map((x, j) =>
                          j === i
                            ? {
                                ...x,
                                label: {
                                  ...x.label,
                                  [lang === 'he' ? 'he' : 'en']: e.target.value,
                                },
                              }
                            : x,
                        ),
                      )
                    }
                  />
                  {!fixed && (
                    <button
                      type="button"
                      aria-label={t('status.remove')}
                      className="px-1.5 text-subtle hover:text-danger"
                      onClick={() => setDraft((d) => d.filter((_, j) => j !== i))}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
                {palette === i && (
                  <div className="absolute start-0 top-9 z-10 grid grid-cols-6 gap-2 rounded-lg border border-line bg-panel p-2.5 shadow-xl">
                    {STATUS_NAMES.map((n) => (
                      <button
                        key={n}
                        type="button"
                        aria-label={n}
                        title={n}
                        className={`h-6 w-6 rounded-full ${o.color === n ? 'ring-2 ring-fg ring-offset-2 ring-offset-panel' : ''}`}
                        style={{ background: STATUS_HEX[n] }}
                        onClick={() => {
                          setDraft((d) => d.map((x, j) => (j === i ? { ...x, color: n } : x)));
                          setPalette(null);
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {!fixed && (
            <button
              type="button"
              className="flex h-8 items-center justify-center gap-1 rounded-md border border-dashed border-line text-[12px] text-muted hover:bg-hover hover:text-fg"
              onClick={() => {
                const used = new Set(draft.map((o) => o.color));
                const color = STATUS_NAMES.find((n) => !used.has(n)) ?? 'gray';
                const name = t('status.newLabel');
                let value = slug(`l_${Date.now().toString(36)}`);
                while (draft.some((o) => o.value === value)) value = `${value}_x`;
                setDraft((d) => [...d, { value, label: { he: name, en: name }, color }]);
              }}
            >
              <Plus size={12} /> {t('status.addLabel')}
            </button>
          )}
          {err && <div className="text-[12px] text-danger">{err}</div>}
          <div className="mt-1 flex gap-2">
            <button
              type="button"
              className="h-8 flex-1 rounded-md bg-primary text-[12px] font-medium text-primary-fg"
              onClick={() => void save()}
            >
              {t('status.apply')}
            </button>
            <button
              type="button"
              className="h-8 rounded-md border border-line px-3 text-[12px]"
              onClick={() => {
                setDraft(options);
                setEdit(false);
                setPalette(null);
              }}
            >
              {t('grid.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
