import { useCallback, type ReactNode } from 'react';
import { useShortcut, type ShortcutEvent } from './shortcuts.ts';

/** Shared building blocks for the module pages. */

export const cell = 'border-b border-line px-3 py-2 group-last:border-b-0';
export const head = 'border-b border-line px-3 py-2 text-start text-xs font-medium';
export const input =
  'h-8 rounded-md border border-input bg-ink px-2.5 text-[13px] outline-none placeholder:text-subtle focus:border-ring';
export const button =
  'h-8 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-fg transition-opacity hover:opacity-90 disabled:opacity-30';

export function Tabs<T extends string>({
  value,
  onChange,
  items,
}: {
  value: T;
  onChange: (v: T) => void;
  items: [T, string][];
}) {
  // Priority: Shift+arrows (and Alt+arrows) move between tabs and sub-screens.
  const onKey = useCallback(
    (e: ShortcutEvent) => {
      if (e !== 'tab-next' && e !== 'tab-prev') return;
      const i = items.findIndex(([k]) => k === value);
      const next = items[(i + (e === 'tab-next' ? 1 : items.length - 1)) % items.length];
      if (next) onChange(next[0]);
    },
    [items, value, onChange],
  );
  useShortcut(onKey);
  return (
    <div className="mb-5 flex gap-5 border-b border-line">
      {items.map(([k, label]) => (
        <button
          key={k}
          type="button"
          onClick={() => onChange(k)}
          className={`-mb-px border-b-2 pb-2 text-[13px] transition-colors ${value === k ? 'border-fg font-medium text-fg' : 'border-transparent text-muted hover:text-fg'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function Table({ cols, rows }: { cols: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-line">
      <table className="w-full border-collapse text-[13px]">
        <thead className="bg-panel text-muted">
          <tr>
            {cols.map((c) => (
              <th key={c} className={head}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="group transition-colors hover:bg-hover/60">
              {r.map((v, j) => (
                <td key={j} className={cell}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const num = (v: string | number) => (
  <bdi className="tabular-nums">
    {Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
  </bdi>
);
