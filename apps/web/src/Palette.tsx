import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KEY_TABLE } from './shortcuts.ts';

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

/** Search a screen, report or action (Priority Ctrl+]): type, arrows, Enter. */
export function Palette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (
      s ? items.filter((x) => `${x.label} ${x.hint ?? ''}`.toLowerCase().includes(s)) : items
    ).slice(0, 12);
  }, [q, items]);
  const pick = (x: PaletteItem | undefined) => {
    if (!x) return;
    x.run();
    onClose();
  };
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-24"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl border border-line bg-popover shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={ref}
          className="h-11 w-full border-b border-line bg-transparent px-4 text-sm outline-none placeholder:text-subtle"
          placeholder={t('pal.placeholder')}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setI(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setI((v) => Math.min(v + 1, shown.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setI((v) => Math.max(v - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(shown[i]);
            } else if (e.key === 'Escape') onClose();
          }}
        />
        <div className="max-h-80 overflow-y-auto p-1">
          {shown.map((x, k) => (
            <button
              key={x.id}
              type="button"
              onMouseEnter={() => setI(k)}
              onClick={() => pick(x)}
              className={`flex w-full items-center justify-between rounded-md px-3 py-2 text-start text-[13px] ${k === i ? 'bg-hover' : ''}`}
            >
              <span>{x.label}</span>
              {x.hint && <span className="text-xs text-subtle">{x.hint}</span>}
            </button>
          ))}
          {!shown.length && (
            <div className="px-3 py-6 text-center text-[13px] text-muted">{t('pal.none')}</div>
          )}
        </div>
      </div>
    </div>
  );
}

/** F1: the key table. */
export function KeyHelp({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  useEffect(() => {
    const fn = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-line bg-popover p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 text-sm font-semibold">{t('keys.title')}</div>
        <div className="mb-4 text-xs text-muted">{t('keys.desc')}</div>
        <table className="w-full text-[13px]">
          <tbody>
            {KEY_TABLE.map(([keys, he, en]) => (
              <tr key={keys} className="border-b border-line last:border-0">
                <td className="py-1.5 text-muted">{i18n.language === 'he' ? he : en}</td>
                <td className="py-1.5 text-end">
                  <kbd
                    dir="ltr"
                    className="rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[11px]"
                  >
                    {keys}
                  </kbd>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
