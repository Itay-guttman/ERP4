import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { PaintBucket, Pencil, Plus, X } from 'lucide-react';

/**
 * monday-style status: the whole cell in the label's colour (or a pill, per column). Click to
 * pick a label; "Edit labels" renames, recolours, adds and removes labels (removing only labels
 * that no record uses).
 */

export const STATUS_HEX: Record<string, string> = {
  gray: '#c4c4c4',
  blue: '#579bfc',
  green: '#00c875',
  yellow: '#ffcb00',
  orange: '#fdab3d',
  red: '#df2f4a',
  purple: '#a25ddc',
  pink: '#ff158a',
  teal: '#4eccc6',
  navy: '#225091',
  brown: '#7f5347',
  lime: '#9cd326',
  // The rest of monday's palette.
  grass: '#037f4c',
  saffron: '#cab641',
  sunset: '#ff642e',
  peach: '#ffadad',
  berry: '#bb3354',
  magenta: '#e2445c',
  bubble: '#faa1f1',
  lavender: '#e484bd',
  violet: '#9d50dd',
  indigo: '#6645a9',
  plum: '#784bd1',
  royal: '#5559df',
  sky: '#66ccff',
  steel: '#68a1bd',
  aqua: '#0086c0',
  slate: '#a9bee8',
  smoke: '#808080',
  graphite: '#333333',
  chocolate: '#5d3a1a',
  rose: '#f65f7c',
  tan: '#bca58a',
  ice: '#9aadbd',
  sienna: '#a0522d',
  cobalt: '#3c69e7',
  sea: '#175a63',
  lilac: '#b57de3',
  powder: '#c3d5ec',
  mauve: '#9d99b9',
  coffee: '#5c4033',
  dark_red: '#9a1b30',
  sand: '#e7c69b',
};
export const STATUS_NAMES = Object.keys(STATUS_HEX);
/** Built-in statuses take colours by meaning. */
export const MEANING: Record<string, string> = {
  open: 'blue',
  new: 'blue',
  draft: 'gray',
  partial: 'orange',
  working: 'orange',
  in_progress: 'orange',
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

/** Dark text on light colours, white on the rest. */
const ink = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const l = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return l > 0.72 ? '#323338' : '#ffffff';
};

export function StatusChip({
  label,
  hex,
  style,
}: {
  label: string;
  hex: string;
  style: 'fill' | 'pill';
}) {
  if (style === 'fill')
    return (
      <div
        className="flex h-full min-h-[34px] w-full items-center justify-center px-2 text-[12.5px] font-medium"
        style={{ background: hex, color: ink(hex) }}
      >
        <span className="truncate">{label}</span>
      </div>
    );
  return (
    <span
      className="inline-flex max-w-full items-center rounded-full px-2.5 py-0.5 text-[12px] font-medium"
      style={{ background: hex, color: ink(hex) }}
    >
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
          <div className="grid gap-1.5">
            {options.map((o) => (
              <button
                key={o.value}
                type="button"
                onClick={() => onPick(o.value)}
                className={`h-8 rounded-md text-[13px] font-medium transition-transform hover:scale-[1.02] ${value === o.value ? 'ring-2 ring-fg/40 ring-offset-1 ring-offset-panel' : ''}`}
                style={{ background: hexOf(o, o.value), color: ink(hexOf(o, o.value) as string) }}
              >
                {label(o)}
              </button>
            ))}
            <button
              type="button"
              onClick={() => onPick(null)}
              className="h-8 rounded-md border border-dashed border-line text-muted hover:bg-hover"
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
                {/* monday: the label in its colour, a paint bucket to recolour, the name edited in place. */}
                <div
                  className="flex h-8 items-center gap-1 rounded-md border border-line ps-1"
                  style={{ borderInlineStartColor: hex, borderInlineStartWidth: 4 }}
                >
                  <button
                    type="button"
                    aria-label={t('status.color')}
                    title={t('status.color')}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded"
                    style={{ background: hex, color: ink(hex) }}
                    onClick={() => setPalette(palette === i ? null : i)}
                  >
                    <PaintBucket size={12} />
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
                  <div className="absolute start-0 top-9 z-10 grid grid-cols-4 gap-1.5 rounded-lg border border-line bg-panel p-2.5 shadow-xl">
                    {STATUS_NAMES.map((n) => (
                      <button
                        key={n}
                        type="button"
                        aria-label={n}
                        title={n}
                        className={`h-7 w-7 rounded ${o.color === n ? 'ring-2 ring-fg ring-offset-1 ring-offset-panel' : ''}`}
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
