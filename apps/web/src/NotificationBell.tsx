import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell } from 'lucide-react';
import { call, read } from './finance.ts';
import { loadIdentity } from './api.ts';

/** The bell: system notices for this person (set-password links, stopped webhooks, failed billing). */
export function NotificationBell() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const notes = useQuery({
    queryKey: ['notifications'],
    queryFn: () =>
      read<{ id: string; text: string; read_at: string | null; created_at: string }[]>(
        '/v1/notifications',
      ),
    refetchInterval: 30_000,
  });
  const unread = (notes.data ?? []).filter((n) => !n.read_at).length;
  return (
    <div className="relative">
      <button
        type="button"
        aria-label={t('notif.title')}
        onClick={() => {
          setOpen((v) => !v);
          if (unread)
            void loadIdentity()
              .then((id) =>
                call(`/v1/notifications/read?companyId=${id.companyId}`, { method: 'POST' }),
              )
              .then(() => qc.invalidateQueries({ queryKey: ['notifications'] }));
        }}
        className="relative grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
      >
        <Bell size={15} />
        {unread > 0 && (
          <span className="absolute -end-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] text-white">
            {unread}
          </span>
        )}
      </button>
      {open && <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />}
      {open && (
        <div className="absolute end-0 top-8 z-20 w-80 rounded-lg border border-line bg-popover p-2 shadow-xl">
          {(notes.data ?? []).length ? (
            (notes.data ?? []).slice(0, 15).map((n) => (
              <div key={n.id} className="rounded px-2 py-1.5 text-[13px] hover:bg-hover">
                <div>{n.text}</div>
                <div className="text-[11px] text-subtle">
                  {n.created_at.slice(0, 16).replace('T', ' ')}
                </div>
              </div>
            ))
          ) : (
            <div className="px-2 py-3 text-center text-[13px] text-muted">{t('notif.none')}</div>
          )}
        </div>
      )}
    </div>
  );
}
