import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ExternalLink, Play, Plug, Zap } from 'lucide-react';
import { call, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { loc, useUiModules } from './ModulePages.tsx';
import { useSources } from './Screen.tsx';
import { button, input } from './ui.tsx';

/**
 * Engini: ERP4's integration and automation engine. Connect once with an Engini API key; then see
 * and run Engini workflows, connect other apps through Engini, and turn ERP4 events into Engini
 * workflows (built in Engini's designer).
 */

interface Status {
  connected: boolean;
  owner: boolean;
  account: {
    key_hint: string;
    workspace_name: string | null;
    workspace_id: string;
    account_email: string | null;
  } | null;
  links: { app: string; signUp: string; apiKeys: string; docs: string };
}
type Row = Record<string, unknown>;

const post = async <T,>(path: string, body: Record<string, unknown>) => {
  const id = await loadIdentity();
  return call<T>(path, {
    method: 'POST',
    body: JSON.stringify({ companyId: id.companyId, ...body }),
  });
};

export function EnginiPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['engini-status'],
    queryFn: () => read<Status>('/v1/engini/status'),
  });
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState('');
  const refresh = () => void qc.invalidateQueries({ queryKey: ['engini-status'] });
  const s = status.data;
  return (
    <section className="grid gap-4 rounded-xl border border-line bg-panel p-5 text-[13px]">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand">
          <Zap size={17} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">{t('eng.title')}</h2>
          <p className="text-muted">{t('eng.desc')}</p>
        </div>
        {s?.connected && (
          <a
            href={s.links.app}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 text-[12px] text-brand"
          >
            Engini <ExternalLink size={12} />
          </a>
        )}
      </div>
      {s && !s.connected && (
        <div className="grid gap-3">
          <ol className="list-decimal space-y-1.5 ps-5 text-muted">
            <li>
              {t('eng.step1')}{' '}
              <a
                href={s.links.signUp}
                target="_blank"
                rel="noreferrer"
                className="text-brand underline"
              >
                app.engini.io
              </a>
            </li>
            <li>{t('eng.step2')}</li>
            <li>{t('eng.step3')}</li>
          </ol>
          <div className="flex flex-wrap gap-2">
            <input
              dir="ltr"
              type="password"
              autoComplete="off"
              className={`${input} min-w-80 flex-1`}
              placeholder="eng_…"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <button
              type="button"
              className={button}
              disabled={!key.startsWith('eng_')}
              onClick={() =>
                void post('/v1/engini/connect', { apiKey: key.trim() })
                  .then(() => {
                    setKey('');
                    setMsg('');
                    refresh();
                  })
                  .catch((e: Error) => setMsg(e.message))
              }
            >
              {t('eng.connect')}
            </button>
          </div>
          {msg && <div className="text-[12px] text-danger">{msg}</div>}
        </div>
      )}
      {s?.connected && s.account && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            <Plug size={13} className="text-success" />
            {t('eng.connected', { ws: s.account.workspace_name ?? s.account.workspace_id })}
            {s.account.account_email && <span dir="ltr">· {s.account.account_email}</span>}
            <span dir="ltr" className="font-mono">
              · {s.account.key_hint}
            </span>
            <button
              type="button"
              className="ms-auto text-muted underline"
              onClick={() => void post('/v1/engini/disconnect', {}).then(refresh)}
            >
              {t('eng.disconnect')}
            </button>
          </div>
          {s.owner ? (
            <>
              <NewAutomation />
              <Workflows />
              <Apps />
            </>
          ) : (
            <div className="text-[12px] text-muted">{t('eng.ownerOnly')}</div>
          )}
        </>
      )}
    </section>
  );
}

function NewAutomation() {
  const { t, i18n } = useTranslation();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [scope, setScope] = useState('*');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="grid gap-2 rounded-lg border border-line p-3">
      <div className="font-medium">{t('eng.newTitle')}</div>
      <div className="text-[12px] text-muted">{t('eng.newDesc')}</div>
      <div className="flex flex-wrap gap-2">
        <input
          className={`${input} min-w-56 flex-1`}
          placeholder={t('eng.newName')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <select className={input} value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="*">{t('eng.anyScreen')}</option>
          {sources
            .filter((s) => !s.name.startsWith('studio.'))
            .map((s) => (
              <option key={s.name} value={s.name}>
                {loc(s.plural, i18n.language)}
              </option>
            ))}
        </select>
        <button
          type="button"
          className={button}
          disabled={!name.trim() || busy}
          onClick={() => {
            setBusy(true);
            setMsg('');
            // Opened during the click (pop-up blockers allow it), pointed at Engini when ready.
            const win = window.open('about:blank', '_blank');
            void post<{ designerUrl: string }>('/v1/engini/automations', {
              name: name.trim(),
              scope,
            })
              .then((r) => {
                setName('');
                void qc.invalidateQueries({ queryKey: ['engini-workflows'] });
                if (win) {
                  win.opener = null;
                  win.location.href = r.designerUrl;
                } else window.open(r.designerUrl, '_blank', 'noopener');
                setMsg(t('eng.newDone'));
              })
              .catch((e: Error) => {
                win?.close();
                setMsg(e.message);
              })
              .finally(() => setBusy(false));
          }}
        >
          {busy ? '…' : t('eng.newCreate')}
        </button>
      </div>
      {msg && <div className="text-[12px] text-muted">{msg}</div>}
    </div>
  );
}

function Workflows() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const wf = useQuery({
    queryKey: ['engini-workflows'],
    queryFn: () => read<Row[]>('/v1/engini/workflows'),
  });
  const [msg, setMsg] = useState('');
  const act = (p: Promise<unknown>) =>
    p
      .then(() => void qc.invalidateQueries({ queryKey: ['engini-workflows'] }))
      .catch((e: Error) => setMsg(e.message));
  return (
    <div className="grid gap-1.5">
      <div className="text-[12px] font-medium text-muted">{t('eng.workflows')}</div>
      {wf.error && <div className="text-[12px] text-danger">{(wf.error as Error).message}</div>}
      {msg && <div className="text-[12px] text-danger">{msg}</div>}
      {(wf.data ?? []).length === 0 && !wf.isLoading && (
        <div className="text-muted">{t('eng.noWorkflows')}</div>
      )}
      {(wf.data ?? []).map((w) => {
        const id = Number(w['workflowId']);
        const on = Boolean(w['enabled']);
        return (
          <div key={id} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
            <span className={`h-2 w-2 rounded-full ${on ? 'bg-success' : 'bg-subtle'}`} />
            <span className="min-w-0 flex-1 truncate font-medium">{String(w['name'] ?? id)}</span>
            <span className="text-[11px] text-subtle">
              {String(w['lastRunAt'] ?? '')
                .slice(0, 16)
                .replace('T', ' ')}
            </span>
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 text-[12px] hover:bg-hover"
              onClick={() => void act(post(`/v1/engini/workflows/${id}/enabled`, { enabled: !on }))}
            >
              {on ? t('eng.turnOff') : t('eng.turnOn')}
            </button>
            <button
              type="button"
              aria-label={t('eng.run')}
              title={t('eng.run')}
              className="rounded border border-line p-1 hover:bg-hover"
              onClick={() => void act(post(`/v1/engini/workflows/${id}/run`, {}))}
            >
              <Play size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Apps() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const conns = useQuery({
    queryKey: ['engini-connections'],
    queryFn: () => read<Row[]>('/v1/engini/connections'),
  });
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState('');
  const apps = useQuery({
    queryKey: ['engini-apps', q],
    queryFn: () => read<Row[]>('/v1/engini/apps', { q }),
    enabled: q.length >= 2,
  });
  /** OAuth through Engini: open the app's sign-in, then create the connection when it is done. */
  const connect = async (slug: string, name: string) => {
    setMsg('');
    // Opened during the click (pop-up blockers allow it), pointed at the sign-in when ready.
    const win = window.open('about:blank', '_blank');
    let s: { signInUrl: string; state: string };
    let authId: number;
    try {
      const detail = await read<{
        authentications?: { id: number }[];
        authenticationMethods?: { id: number }[];
      }>(`/v1/engini/apps/${slug}`);
      authId = (detail.authentications ?? detail.authenticationMethods ?? [])[0]?.id ?? 0;
      s = await post<{ signInUrl: string; state: string }>(`/v1/engini/apps/${slug}/sign-in`, {
        authenticationId: authId,
      });
    } catch (e) {
      win?.close();
      setMsg((e as Error).message);
      return;
    }
    if (win) {
      win.opener = null;
      win.location.href = s.signInUrl;
    } else window.open(s.signInUrl, '_blank', 'noopener');
    setMsg(t('eng.signingIn', { name }));
    // The person is signing in now: a failed check is retried, never closes their window.
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const r = await post<{ done: boolean; status?: string }>('/v1/engini/sign-in/finish', {
          state: s.state,
          application: slug,
          authenticationId: authId,
          name,
        });
        if (r.done) {
          setMsg(t('eng.appConnected', { name }));
          void qc.invalidateQueries({ queryKey: ['engini-connections'] });
          return;
        }
        if (r.status && r.status !== 'pending') {
          setMsg(t('eng.signInFailed', { status: r.status }));
          return;
        }
      } catch {
        /* a blip: check again */
      }
    }
    setMsg(t('eng.signInTimeout', { name }));
  };
  return (
    <div className="grid gap-1.5">
      <div className="text-[12px] font-medium text-muted">{t('eng.apps')}</div>
      <div className="flex flex-wrap gap-1.5">
        {(conns.data ?? []).map((c) => (
          <span
            key={String(c['id'])}
            className="rounded-full border border-line px-2.5 py-0.5 text-[12px]"
          >
            {String(c['name'] ?? c['application'])}
          </span>
        ))}
        {!conns.data?.length && <span className="text-muted">{t('eng.noApps')}</span>}
      </div>
      <input
        className={`${input} w-72`}
        placeholder={t('eng.findApp')}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="flex flex-wrap gap-1.5">
        {(apps.data ?? []).slice(0, 12).map((a) => (
          <button
            key={String(a['slug'])}
            type="button"
            className="rounded-md border border-line px-2.5 py-1 text-[12px] hover:bg-hover"
            onClick={() => void connect(String(a['slug']), String(a['name'] ?? a['slug']))}
          >
            + {String(a['name'] ?? a['slug'])}
          </button>
        ))}
      </div>
      {msg && <div className="text-[12px] text-muted">{msg}</div>}
    </div>
  );
}
