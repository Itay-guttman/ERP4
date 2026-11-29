import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api.ts';
import { useStudioSources } from './Tables.tsx';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { DrillContext, type DrillTarget } from './drill-context.ts';
import { loc, useUiModules } from './ModulePages.tsx';
import { Screen, useSources } from './Screen.tsx';

/** Holds the stack of drill-down windows for the whole app. */
export function DrillHost({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [stack, setStack] = useState<DrillTarget[]>([]);
  const push = useCallback((x: DrillTarget) => setStack((s) => [...s, x].slice(-10)), []);
  const ui = useUiModules();
  const core = useSources(ui.data);
  const entities = useQuery({
    queryKey: ['entities'],
    queryFn: api.entities,
    enabled: stack.length > 0,
  });
  const forms = useQuery({ queryKey: ['forms'], queryFn: api.forms, enabled: stack.length > 0 });
  const studio = useStudioSources(entities.data, forms.data);
  const sources = useMemo(() => [...core, ...studio], [core, studio]);
  const top = stack[stack.length - 1];
  const src = top ? sources.find((s) => s.name === top.source) : undefined;
  const Sep = lang === 'he' ? ChevronLeft : ChevronRight;
  return (
    <DrillContext.Provider value={push}>
      {children}
      {top && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/30"
          onClick={() => setStack([])}
        >
          <div
            className="flex h-full w-[min(1100px,92vw)] flex-col border-s border-line bg-ink shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-1.5 border-b border-line px-5 py-3 text-[13px]">
              {stack.map((x, i) => {
                const s = sources.find((y) => y.name === x.source);
                const label = x.kind === 'rows' ? x.title : s ? loc(s.label, lang) : x.source;
                return (
                  <span key={i} className="flex items-center gap-1.5">
                    {i > 0 && <Sep size={13} className="text-subtle" />}
                    <button
                      type="button"
                      className={
                        i === stack.length - 1 ? 'font-medium' : 'text-muted hover:text-fg'
                      }
                      onClick={() => setStack((st) => st.slice(0, i + 1))}
                    >
                      {label}
                    </button>
                  </span>
                );
              })}
              <button
                type="button"
                aria-label={t('mod.cancel')}
                className="ms-auto rounded p-1 text-muted hover:bg-hover hover:text-fg"
                onClick={() => setStack((st) => st.slice(0, -1))}
              >
                <X size={15} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-5">
              {src ? (
                <Screen
                  key={stack.length}
                  s={src}
                  ui={ui.data}
                  sources={sources}
                  only={
                    top.kind === 'record' ? [top.id] : top.kind === 'rows' ? top.ids : undefined
                  }
                />
              ) : (
                <div className="text-[13px] text-muted">…</div>
              )}
            </div>
          </div>
        </div>
      )}
    </DrillContext.Provider>
  );
}
