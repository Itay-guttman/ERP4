import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, ChevronsUpDown, FlaskConical, Loader2 } from 'lucide-react';
import { loadIdentity, switchCompany } from './api.ts';
import { read } from './finance.ts';

/**
 * The company switcher (sidebar top), and the demo company: a company with sample data to try
 * ERP4 on, created with every new installation. Its data loads the first time it opens.
 */

interface Company {
  id: string;
  code: string;
  name_he: string;
  name_en: string;
  demo: 'he' | 'en' | null;
  demo_loaded: boolean;
}

export function useCompanies() {
  return useQuery({
    queryKey: ['companies'],
    queryFn: async () => ({
      list: await read<Company[]>('/v1/core/companies'),
      current: (await loadIdentity()).companyId,
    }),
    staleTime: 300_000,
  });
}

export function CompanySwitcher({ collapsed }: { collapsed: boolean }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useCompanies();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const tried = useRef<string | null>(null);
  const name = (c: Company) => (i18n.language === 'he' ? c.name_he : c.name_en);
  const list = q.data?.list ?? [];
  const current = list.find((c) => c.id === q.data?.current);

  // First visit to the demo company: load its sample data, then refresh every screen.
  useEffect(() => {
    if (!current?.demo || current.demo_loaded || tried.current === current.id) return;
    tried.current = current.id;
    setLoading(true);
    void (async () => {
      try {
        const r = await fetch('/v1/demo/load', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-erp4-user': (await loadIdentity()).userId,
            'x-erp4-companies': (await loadIdentity()).companyIds.join(','),
          },
          body: JSON.stringify({ companyId: current.id }),
        });
        if (!r.ok) {
          const b = (await r.json().catch(() => ({}))) as { message?: string; error?: string };
          throw new Error(b.message ?? b.error ?? '');
        }
        await qc.invalidateQueries();
      } catch (e) {
        setErr((e as Error).message || t('demo.failed'));
      } finally {
        setLoading(false);
      }
    })();
  }, [current, qc, t]);

  useEffect(() => {
    if (!open) return;
    const out = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', out);
    return () => document.removeEventListener('mousedown', out);
  }, [open]);

  if (list.length < 2 && !current?.demo) return null;
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={current ? name(current) : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`flex w-full items-center gap-2 rounded-md border border-line px-2 py-1.5 text-start text-[12px] hover:bg-hover ${collapsed ? 'justify-center' : ''}`}
      >
        {current?.demo ? (
          <FlaskConical size={14} className="shrink-0 text-amber-500" />
        ) : (
          <span className="grid h-4 w-4 shrink-0 place-items-center rounded bg-secondary text-[9px] font-semibold">
            {current ? name(current).slice(0, 1) : ''}
          </span>
        )}
        {!collapsed && (
          <>
            <span className="min-w-0 flex-1 truncate font-medium">
              {current ? name(current) : ''}
            </span>
            {loading ? (
              <Loader2 size={13} className="animate-spin text-muted" />
            ) : (
              <ChevronsUpDown size={13} className="text-subtle" />
            )}
          </>
        )}
      </button>
      {!collapsed && current?.demo && (
        <div className="mt-1 px-1 text-[11px] leading-snug text-subtle">
          {loading ? t('demo.loading') : err ? err : t('demo.hint')}
        </div>
      )}
      {open && (
        <div
          role="listbox"
          className="absolute inset-x-0 top-full z-50 mt-1 min-w-[220px] rounded-lg border border-line bg-panel p-1 text-[13px] shadow-2xl"
        >
          {list.map((c) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={c.id === current?.id}
              onClick={() => (c.id === current?.id ? setOpen(false) : switchCompany(c.id))}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-hover"
            >
              {c.demo ? (
                <FlaskConical size={14} className="shrink-0 text-amber-500" />
              ) : (
                <span className="grid h-4 w-4 shrink-0 place-items-center rounded bg-secondary text-[9px] font-semibold">
                  {name(c).slice(0, 1)}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate">{name(c)}</span>
              {c.demo && (
                <span className="rounded-full border border-amber-500/40 px-1.5 text-[10px] text-amber-600 dark:text-amber-400">
                  {t('demo.badge')}
                </span>
              )}
              {c.id === current?.id && <Check size={13} className="text-muted" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
