import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  Calendar,
  CheckSquare,
  CircleDot,
  Copy,
  DollarSign,
  ExternalLink,
  Hash,
  Link2,
  Mail,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Phone,
  Plus,
  Search,
  Star,
  Text,
  Trash2,
  Type,
  Users,
  type LucideIcon,
} from 'lucide-react';

/**
 * The parts of a monday-style board that are not about one record: the "+" column picker (one
 * click adds a column), the column header menu, the row menu, and the Undo toast. Built on ERP4's
 * own commands (ui.addField, ui.renameField, ui.removeField / ui.restoreField, <entity>.archive /
 * <entity>.restore); nothing here deletes data.
 */

export type ColType =
  | 'status'
  | 'text'
  | 'people'
  | 'date'
  | 'number'
  | 'checkbox'
  | 'longtext'
  | 'money'
  | 'email'
  | 'phone'
  | 'url'
  | 'rating';

export interface ColDef {
  entity: string;
  key: string;
  type: ColType;
  label: { he: string; en: string };
  options?: { value: string; label: { he: string; en: string }; color?: string }[];
}

const TYPES: { type: ColType; icon: LucideIcon; essential: boolean; color: string }[] = [
  { type: 'status', icon: CircleDot, essential: true, color: '#00c875' },
  { type: 'text', icon: Type, essential: true, color: '#fdab3d' },
  { type: 'people', icon: Users, essential: true, color: '#579bfc' },
  { type: 'date', icon: Calendar, essential: true, color: '#a25ddc' },
  { type: 'number', icon: Hash, essential: true, color: '#fdab3d' },
  { type: 'checkbox', icon: CheckSquare, essential: true, color: '#ff642e' },
  { type: 'longtext', icon: Text, essential: false, color: '#fdab3d' },
  { type: 'money', icon: DollarSign, essential: false, color: '#00c875' },
  { type: 'email', icon: Mail, essential: false, color: '#579bfc' },
  { type: 'phone', icon: Phone, essential: false, color: '#579bfc' },
  { type: 'url', icon: Link2, essential: false, color: '#579bfc' },
  { type: 'rating', icon: Star, essential: false, color: '#ffcb00' },
];

/** A new status column starts with monday's three labels. */
export const DEFAULT_STATUS = [
  { value: 'working_on_it', label: { he: 'בעבודה', en: 'Working on it' }, color: 'orange' },
  { value: 'stuck', label: { he: 'תקוע', en: 'Stuck' }, color: 'red' },
  { value: 'done', label: { he: 'בוצע', en: 'Done' }, color: 'green' },
];

/** A floating box anchored to an element; closes on outside click or Escape. */
export function Float({
  anchor,
  width,
  align = 'center',
  onClose,
  children,
}: {
  anchor: DOMRect;
  width: number;
  align?: 'center' | 'start';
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
  const rtl = document.documentElement.dir === 'rtl';
  const start = align === 'start' ? (rtl ? anchor.right - width : anchor.left) : null;
  const left = Math.max(
    8,
    Math.min(window.innerWidth - width - 8, start ?? anchor.left + anchor.width / 2 - width / 2),
  );
  const top = Math.min(window.innerHeight - 80, anchor.bottom + 4);
  return createPortal(
    <div
      ref={box}
      className="fixed z-50 max-h-[70vh] overflow-auto rounded-xl border border-line bg-panel p-2 text-[13px] text-fg shadow-2xl"
      style={{ top, left, width }}
    >
      {children}
    </div>,
    document.body,
  );
}

function MenuItem({
  icon: Icon,
  label,
  onClick,
  danger,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start hover:bg-hover ${danger ? 'text-danger' : ''}`}
    >
      <Icon size={15} className={danger ? '' : 'text-muted'} />
      {label}
    </button>
  );
}

/** monday's "+" at the end of the header: search, then one click adds a column of that type. */
export function AddColumn({ onAdd }: { onAdd: (type: ColType) => Promise<void> }) {
  const { t } = useTranslation();
  const [at, setAt] = useState<DOMRect | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const name = (type: ColType) => t(`col.type.${type}`);
  const hits = TYPES.filter(
    (x) => !q.trim() || name(x.type).toLowerCase().includes(q.trim().toLowerCase()),
  );
  const pick = async (type: ColType) => {
    setBusy(true);
    setErr('');
    try {
      await onAdd(type);
      setAt(null);
      setQ('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const tile = (x: (typeof TYPES)[number]) => (
    <button
      key={x.type}
      type="button"
      disabled={busy}
      onClick={() => void pick(x.type)}
      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-hover disabled:opacity-50"
    >
      <span
        className="grid h-5 w-5 place-items-center rounded text-white"
        style={{ background: x.color }}
      >
        <x.icon size={12} />
      </span>
      {name(x.type)}
    </button>
  );
  return (
    <>
      <button
        type="button"
        aria-label={t('col.add')}
        title={t('col.add')}
        onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())}
        className="grid h-full w-full place-items-center text-muted hover:text-fg"
      >
        <Plus size={16} />
      </button>
      {at && (
        <Float anchor={at} width={320} onClose={() => setAt(null)}>
          <label className="mb-2 flex h-8 items-center gap-2 rounded-md border border-brand px-2">
            <Search size={14} className="text-muted" />
            <input
              autoFocus
              className="min-w-0 flex-1 bg-transparent outline-none"
              placeholder={t('col.search')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && hits[0]) void pick(hits[0].type);
              }}
            />
          </label>
          {q.trim() ? (
            <div className="grid grid-cols-2 gap-0.5">{hits.map(tile)}</div>
          ) : (
            <>
              <div className="px-2 pb-1 text-[11px] text-muted">{t('col.essentials')}</div>
              <div className="grid grid-cols-2 gap-0.5">
                {TYPES.filter((x) => x.essential).map(tile)}
              </div>
              <div className="mt-2 px-2 pb-1 text-[11px] text-muted">{t('col.more')}</div>
              <div className="grid grid-cols-2 gap-0.5">
                {TYPES.filter((x) => !x.essential).map(tile)}
              </div>
            </>
          )}
          {!hits.length && <div className="px-2 py-2 text-muted">{t('col.none')}</div>}
          {err && <div className="px-2 pt-1 text-[11px] text-danger">{err}</div>}
        </Float>
      )}
    </>
  );
}

/** A column header the company added: its name, renamed in place, and its "..." menu. */
export function ColumnHeader({
  col,
  lang,
  onRename,
  onRemove,
}: {
  col: ColDef;
  lang: string;
  onRename: (label: { he: string; en: string }) => Promise<void>;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [at, setAt] = useState<DOMRect | null>(null);
  const [edit, setEdit] = useState(false);
  const name = lang === 'he' ? col.label.he : col.label.en;
  const [v, setV] = useState(name);
  useEffect(() => setV(name), [name]);
  const done = async () => {
    setEdit(false);
    const n = v.trim();
    if (!n || n === name) return setV(name);
    // One name for both languages until someone sets the other.
    await onRename(lang === 'he' ? { ...col.label, he: n } : { ...col.label, en: n }).catch(() =>
      setV(name),
    );
  };
  return (
    <div className="group/h flex items-center justify-center gap-1">
      {edit ? (
        <input
          autoFocus
          className="w-full rounded border border-brand bg-bg px-1 text-center text-fg outline-none"
          value={v}
          onChange={(e) => setV(e.target.value)}
          onBlur={() => void done()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void done();
            if (e.key === 'Escape') {
              setV(name);
              setEdit(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="truncate rounded px-1 hover:outline hover:outline-1 hover:outline-line"
          onClick={() => setEdit(true)}
        >
          {name}
        </button>
      )}
      <button
        type="button"
        aria-label={t('col.menu')}
        onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())}
        className="shrink-0 text-muted opacity-0 hover:text-fg group-hover/h:opacity-100"
      >
        <MoreHorizontal size={14} />
      </button>
      {at && (
        <Float anchor={at} width={200} align="start" onClose={() => setAt(null)}>
          <MenuItem
            icon={Pencil}
            label={t('col.rename')}
            onClick={() => {
              setAt(null);
              setEdit(true);
            }}
          />
          <div className="my-1 border-t border-line" />
          <MenuItem
            icon={Trash2}
            label={t('col.remove')}
            danger
            onClick={() => {
              setAt(null);
              onRemove();
            }}
          />
        </Float>
      )}
    </div>
  );
}

/** monday's row menu, opened from the "..." beside a row. */
export function RowMenu({
  onOpen,
  onAddSub,
  onDuplicate,
  onArchive,
}: {
  onOpen?: (() => void) | undefined;
  onAddSub?: (() => void) | undefined;
  onDuplicate: () => void;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  const [at, setAt] = useState<DOMRect | null>(null);
  const run = (f: () => void) => () => {
    setAt(null);
    f();
  };
  return (
    <>
      <button
        type="button"
        aria-label={t('row.menu')}
        onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())}
        className="grid h-6 w-6 place-items-center rounded text-muted hover:bg-hover hover:text-fg"
      >
        <MoreHorizontal size={15} />
      </button>
      {at && (
        <Float anchor={at} width={210} align="start" onClose={() => setAt(null)}>
          {onOpen && <MenuItem icon={Maximize2} label={t('row.open')} onClick={run(onOpen)} />}
          {onAddSub && <MenuItem icon={Plus} label={t('row.addSub')} onClick={run(onAddSub)} />}
          <MenuItem icon={Copy} label={t('row.duplicate')} onClick={run(onDuplicate)} />
          <div className="my-1 border-t border-line" />
          <MenuItem icon={Archive} label={t('row.archive')} onClick={run(onArchive)} danger />
        </Float>
      )}
    </>
  );
}

export interface Toast {
  id: number;
  text: string;
  undo?: (() => Promise<void>) | undefined;
}

/** The bottom toast: what just happened, with Undo for archive and remove. */
export function Toasts({ items, onDone }: { items: Toast[]; onDone: (id: number) => void }) {
  if (!items.length) return null;
  return createPortal(
    <div className="fixed inset-x-0 bottom-6 z-50 flex flex-col items-center gap-2">
      {items.map((x) => (
        <ToastItem key={x.id} x={x} onDone={onDone} />
      ))}
    </div>,
    document.body,
  );
}

/** One toast with its own timer (a new toast does not restart the others). */
function ToastItem({ x, onDone }: { x: Toast; onDone: (id: number) => void }) {
  const { t } = useTranslation();
  useEffect(() => {
    const timer = setTimeout(() => onDone(x.id), 6000);
    return () => clearTimeout(timer);
  }, [x.id, onDone]);
  return (
    <div
      role="status"
      className="flex items-center gap-4 rounded-lg bg-[#00854d] px-4 py-2.5 text-[13px] text-white shadow-2xl"
    >
      <span>{x.text}</span>
      {x.undo && (
        <button
          type="button"
          className="rounded border border-white/70 px-2.5 py-0.5 font-medium hover:bg-white/10"
          onClick={() => {
            onDone(x.id);
            void x.undo?.();
          }}
        >
          {t('toast.undo')}
        </button>
      )}
      <button
        type="button"
        aria-label="×"
        className="text-white/80 hover:text-white"
        onClick={() => onDone(x.id)}
      >
        ×
      </button>
    </div>
  );
}

/** A link cell value (email, phone, url) that still edits on click. */
export function LinkValue({ type, value }: { type: ColType; value: string }) {
  const href =
    type === 'email' ? `mailto:${value}` : type === 'phone' ? `tel:${value}` : String(value);
  return (
    <a
      href={href}
      target={type === 'url' ? '_blank' : undefined}
      rel="noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="inline-flex shrink-0 text-muted hover:text-brand"
      aria-label={value}
    >
      <ExternalLink size={12} />
    </a>
  );
}
