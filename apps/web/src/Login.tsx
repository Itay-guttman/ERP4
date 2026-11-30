import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import i18n from 'i18next';
import type { MessageKey } from '@erp4/i18n';
import { KeyRound, Link2, LogOut, ShieldCheck } from 'lucide-react';
import { loadIdentity, resetIdentity } from './api.ts';
import { call } from './finance.ts';
import { Wordmark } from './Logo.tsx';
import { useEdition } from './edition.ts';
import { applyLocale } from './i18n.ts';
import { button, input } from './ui.tsx';

/**
 * Login: e-mail and password, Google, Microsoft and the company's SSO. Only invited people get
 * in (an owner adds them and sends a set-password link, or they log in with the provider whose
 * e-mail matches). The session lives in an HttpOnly cookie.
 */

interface PublicProvider {
  id: string;
  kind: 'google' | 'microsoft' | 'oidc';
  label: string;
  sso: boolean;
}

const post = async (path: string, body: unknown) => {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-erp4-csrf': '1' },
    body: JSON.stringify(body),
  });
  const b = (await r.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!r.ok)
    throw Object.assign(new Error(b.message ?? b.error ?? r.statusText), { status: r.status });
  return b;
};

function GoogleIcon() {
  return (
    <svg viewBox="0 0 48 48" width="16" height="16" aria-hidden>
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.3-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.3-.4-3.5z"
      />
    </svg>
  );
}
function MicrosoftIcon() {
  return (
    <svg viewBox="0 0 21 21" width="15" height="15" aria-hidden>
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

/** After login, an AI client's approval page (OAuth) continues where it was. */
const loginReturn = () => {
  const r = new URLSearchParams(window.location.search).get('login_return') ?? '';
  return /^\/v1\/oauth\/authorize\?/.test(r) ? r : null;
};

const ERRORS: Record<string, MessageKey> = {
  not_invited: 'auth.err.notInvited',
  cancelled: 'auth.err.cancelled',
  expired: 'auth.err.expired',
};

function Shell({ children }: { children: ReactNode }) {
  const edition = useEdition();
  return (
    <div className="dot-grid-soft flex min-h-full items-center justify-center bg-ink px-4 py-10 text-fg">
      <div className="w-full max-w-[380px] rounded-2xl border border-line bg-panel p-7 shadow-xl">
        <div className="mb-6 flex justify-center">
          {edition.pages ? (
            <span className="text-xl font-semibold tracking-tight">{edition.name}</span>
          ) : (
            <Wordmark />
          )}
        </div>
        {children}
        <LangSwitch />
      </div>
    </div>
  );
}

/** English by default; one click for Hebrew (remembered on this browser). */
function LangSwitch() {
  const { i18n } = useTranslation();
  const he = i18n.language === 'he';
  return (
    <div className="mt-4 text-center">
      <button
        type="button"
        onClick={() => applyLocale(he ? 'en' : 'he')}
        className="text-[11px] text-subtle hover:text-fg"
      >
        {he ? 'English' : 'עברית'}
      </button>
    </div>
  );
}

export function LoginPage({ onDone }: { onDone: () => void }) {
  const edition = useEdition();
  const { t } = useTranslation();
  const providers = useQuery({
    queryKey: ['auth-providers'],
    queryFn: async () =>
      (await (await fetch('/v1/auth/providers')).json()) as {
        providers: PublicProvider[];
        signup?: boolean;
      },
  });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sso, setSso] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const params = new URLSearchParams(window.location.search);
  const urlErr = params.get('login_error');
  const [msg, setMsg] = useState(urlErr ? t(ERRORS[urlErr] ?? 'auth.err.generic') : '');
  const list = providers.data?.providers ?? [];
  const google = list.find((p) => p.kind === 'google');
  const microsoft = list.find((p) => p.kind === 'microsoft');
  const hasSso = list.some((p) => p.kind === 'oidc' || p.sso);
  const go = (id: string) => {
    window.location.href = `/v1/auth/oidc/${id}/start?returnTo=${encodeURIComponent(loginReturn() ?? '/')}`;
  };
  const login = async () => {
    setBusy(true);
    setMsg('');
    try {
      if (sso) {
        const r = (await post('/v1/auth/sso/discover', { email })) as { providerId?: string };
        if (r.providerId) go(r.providerId);
        return;
      }
      await post('/v1/auth/login', { email, password });
      const back = loginReturn();
      if (back) {
        window.location.href = back;
        return;
      }
      window.history.replaceState(null, '', '/');
      onDone();
    } catch (e) {
      const s = (e as { status?: number }).status;
      setMsg(
        s === 429
          ? t('auth.err.locked')
          : s === 404 && sso
            ? t('auth.err.noSso')
            : s === 401
              ? t('auth.err.wrong')
              : (e as Error).message,
      );
    } finally {
      setBusy(false);
    }
  };
  const btn =
    'flex h-10 w-full items-center justify-center gap-2.5 rounded-lg border border-line bg-ink text-[13px] font-medium hover:bg-hover';
  return (
    <Shell>
      <h1 className="mb-1 text-center text-lg font-semibold tracking-tight">
        {t('auth.title', { name: edition.name })}
      </h1>
      <p className="mb-6 text-center text-[13px] text-muted">{t('auth.subtitle')}</p>
      <div className="grid gap-2">
        {google && (
          <button type="button" className={btn} onClick={() => go(google.id)}>
            <GoogleIcon /> {t('auth.google')}
          </button>
        )}
        {microsoft && (
          <button type="button" className={btn} onClick={() => go(microsoft.id)}>
            <MicrosoftIcon /> {t('auth.microsoft')}
          </button>
        )}
        {hasSso && (
          <button
            type="button"
            className={btn}
            onClick={() => {
              setSso((v) => !v);
              setMsg('');
            }}
          >
            <ShieldCheck size={15} /> {sso ? t('auth.withPassword') : t('auth.sso')}
          </button>
        )}
      </div>
      {(google || microsoft || hasSso) && (
        <div className="my-5 flex items-center gap-3 text-[11px] text-subtle">
          <div className="h-px flex-1 bg-line" />
          {t('auth.or')}
          <div className="h-px flex-1 bg-line" />
        </div>
      )}
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void login();
        }}
      >
        <label className="grid gap-1 text-[12px] text-muted">
          {sso ? t('auth.workEmail') : t('auth.email')}
          <input
            dir="ltr"
            type="email"
            autoComplete="username"
            className={`${input} h-10`}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </label>
        {!sso && (
          <label className="grid gap-1 text-[12px] text-muted">
            {t('auth.password')}
            <input
              dir="ltr"
              type="password"
              autoComplete="current-password"
              className={`${input} h-10`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
        )}
        {msg && <div className="text-[12px] text-danger">{msg}</div>}
        <button type="submit" className={`${button} h-10`} disabled={busy}>
          {busy ? '…' : sso ? t('auth.continueSso') : t('auth.login')}
        </button>
        {!sso && (
          <button
            type="button"
            className="text-[12px] text-muted underline-offset-2 hover:text-fg hover:underline"
            onClick={() => {
              if (!email.includes('@')) {
                setMsg(t('auth.forgotEmailFirst'));
                return;
              }
              setMsg('');
              void post('/v1/auth/forgot', { email })
                .then((r) =>
                  setNote(
                    (r as { mail?: boolean }).mail ? t('auth.forgotSent') : t('auth.forgotNoMail'),
                  ),
                )
                .catch(() => setNote(t('auth.forgotSent')));
            }}
          >
            {t('auth.forgot')}
          </button>
        )}
        {note && <div className="text-[12px] text-success">{note}</div>}
      </form>
      <p className="mt-5 text-center text-[11px] text-subtle">
        {t(providers.data?.signup && list.length ? 'auth.signup' : 'auth.invited')}
      </p>
    </Shell>
  );
}

export function SetPasswordPage({ token, onDone }: { token: string; onDone: () => void }) {
  const { t } = useTranslation();
  const who = useQuery({
    queryKey: ['reset', token],
    queryFn: async () => {
      const r = await fetch(`/v1/auth/reset/${encodeURIComponent(token)}`);
      if (!r.ok) throw new Error('expired');
      return (await r.json()) as { email: string };
    },
    retry: false,
  });
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (pw !== again) {
      setMsg(t('auth.err.differ'));
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      await post('/v1/auth/reset', { token, password: pw });
      window.history.replaceState(null, '', '/');
      onDone();
    } catch (e) {
      setMsg((e as { status?: number }).status === 404 ? t('auth.err.expired') : t('auth.rule'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <h1 className="mb-1 text-center text-lg font-semibold tracking-tight">
        {t('auth.setTitle')}
      </h1>
      {who.isError ? (
        <p className="text-center text-[13px] text-danger">{t('auth.err.expired')}</p>
      ) : (
        <form
          className="mt-5 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="text-center text-[13px] text-muted" dir="ltr">
            {who.data?.email ?? '…'}
          </div>
          <input
            type="email"
            hidden
            readOnly
            autoComplete="username"
            value={who.data?.email ?? ''}
          />
          <label className="grid gap-1 text-[12px] text-muted">
            {t('auth.newPassword')}
            <input
              dir="ltr"
              type="password"
              autoComplete="new-password"
              className={`${input} h-10`}
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              required
            />
          </label>
          <label className="grid gap-1 text-[12px] text-muted">
            {t('auth.again')}
            <input
              dir="ltr"
              type="password"
              autoComplete="new-password"
              className={`${input} h-10`}
              value={again}
              onChange={(e) => setAgain(e.target.value)}
              required
            />
          </label>
          <div className="text-[11px] text-subtle">{t('auth.rule')}</div>
          {msg && <div className="text-[12px] text-danger">{msg}</div>}
          <button type="submit" className={`${button} h-10`} disabled={busy}>
            {t('auth.setSave')}
          </button>
        </form>
      )}
    </Shell>
  );
}

/** Shows the app to a logged-in person, the login page to everyone else. */
export function AuthGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const params = new URLSearchParams(window.location.search);
  const setToken = params.get('set_password');
  const me = useQuery({
    queryKey: ['auth-me'],
    queryFn: async () => {
      try {
        return await loadIdentity();
      } catch (e) {
        if ((e as Error).message === 'login') return null;
        throw e;
      }
    },
    retry: false,
    staleTime: Infinity,
  });
  const done = () => {
    resetIdentity();
    void qc.resetQueries();
  };
  useEffect(() => {
    const out = () => {
      resetIdentity();
      qc.setQueryData(['auth-me'], null);
    };
    window.addEventListener('erp4:logged-out', out);
    return () => window.removeEventListener('erp4:logged-out', out);
  }, [qc]);
  if (setToken) return <SetPasswordPage token={setToken} onDone={done} />;
  if (me.isLoading) return null;
  // The server did not answer (not "logged out"): offer to try again.
  if (me.isError)
    return (
      <Shell>
        <p className="mb-4 text-center text-[13px] text-muted">{t('auth.down')}</p>
        <button type="button" className={`${button} h-10 w-full`} onClick={() => void me.refetch()}>
          {t('auth.retry')}
        </button>
      </Shell>
    );
  if (!me.data) return <LoginPage onDone={done} />;
  return <>{children}</>;
}

export async function logout(everywhere = false): Promise<void> {
  const r = await fetch(everywhere ? '/v1/auth/logout-all' : '/v1/auth/logout', {
    method: 'POST',
    headers: { 'x-erp4-csrf': '1' },
  }).catch(() => null);
  // Logging out everywhere must not look done when it was not.
  if (everywhere && !r?.ok) {
    window.alert(i18n.t('auth.logoutAllFailed'));
    return;
  }
  resetIdentity();
  window.location.href = '/';
}

export function LogoutButton({ label }: { label: string }) {
  return (
    <button
      type="button"
      onClick={() => void logout()}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg"
    >
      <LogOut size={15} /> {label}
    </button>
  );
}

// ---------------- Settings: who signed up (installation admin) ----------------

interface Signup {
  id: string;
  created_at: string;
  email: string;
  name: string | null;
  picture: string | null;
  workspace_domain: string | null;
  edition: string | null;
  source: Record<string, string>;
  last_seen: string | null;
  own_companies: number;
}

/** New accounts from open sign-up, with where they came from. Hidden for anyone but the admin. */
export function SignupList() {
  const { t, i18n } = useTranslation();
  const q = useQuery({
    queryKey: ['auth-signups'],
    queryFn: async () => {
      const r = await fetch('/v1/auth/signups');
      if (r.status === 403) return null;
      if (!r.ok) throw new Error(r.statusText);
      return ((await r.json()) as { signups: Signup[] }).signups;
    },
  });
  const [test, setTest] = useState<string | null>(null);
  if (!q.data) return null;
  const sendTest = async () => {
    setTest(t('signups.testSending'));
    const r = await fetch('/v1/auth/signups/test', {
      method: 'POST',
      headers: { 'x-erp4-csrf': '1' },
    }).catch(() => null);
    const j = r?.ok ? ((await r.json()) as { sent: boolean; reason?: string }) : null;
    setTest(
      j?.sent
        ? t('signups.testSent')
        : t('signups.testFailed', {
            reason: j?.reason ?? (r ? `HTTP ${r.status}` : 'network error'),
          }),
    );
  };
  const when = (v: string | null) =>
    v ? new Date(v).toLocaleString(i18n.language === 'he' ? 'he-IL' : 'en-US') : '';
  return (
    <div className="mt-8">
      <h2 className="text-sm font-semibold">{t('signups.title', { n: q.data.length })}</h2>
      <p className="mb-3 text-[12px] text-muted">{t('signups.desc')}</p>
      <div className="mb-3 flex items-center gap-3">
        <button type="button" className={button} onClick={() => void sendTest()}>
          {t('signups.test')}
        </button>
        {test && <span className="text-[12px] text-muted">{test}</span>}
      </div>
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full text-[12px]">
          <thead className="text-start text-muted">
            <tr>
              <th className="px-3 py-2 text-start font-medium">{t('signups.person')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('signups.company')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('signups.source')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('signups.when')}</th>
              <th className="px-3 py-2 text-start font-medium">{t('signups.lastSeen')}</th>
            </tr>
          </thead>
          <tbody>
            {q.data.map((s) => (
              <tr key={s.id} className="border-t border-line align-top">
                <td className="px-3 py-2">
                  <div className="font-medium">{s.name ?? s.email}</div>
                  <bdi dir="ltr" className="text-muted">
                    {s.email}
                  </bdi>
                </td>
                <td className="px-3 py-2">
                  {s.workspace_domain ?? t('signups.personal')}
                  {s.own_companies > 0 && (
                    <div className="text-muted">{t('signups.own', { n: s.own_companies })}</div>
                  )}
                </td>
                <td className="px-3 py-2" dir="ltr">
                  {Object.entries(s.source)
                    .map(([k, v]) => `${k.replace('utm_', '')}: ${v}`)
                    .join(' · ') || '·'}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{when(s.created_at)}</td>
                <td className="px-3 py-2 whitespace-nowrap">{when(s.last_seen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------- Settings: how people log in (owners) ----------------

interface AdminProvider {
  id: string;
  kind: 'google' | 'microsoft' | 'oidc';
  label: string;
  issuer: string;
  client_id: string;
  tenant: string | null;
  domains: string[];
  enabled: boolean;
}
interface PersonRow {
  user_id: string;
  email: string;
  display_name: string;
  status: string;
  roles: string[];
  has_password: boolean;
  providers: string[];
  last_seen: string | null;
}

export function LoginSettings() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const admin = useQuery({
    queryKey: ['auth-admin'],
    queryFn: () =>
      call<{ providers: AdminProvider[]; redirectUri: string }>('/v1/auth/providers/admin'),
    retry: false,
  });
  const people = useQuery({
    queryKey: ['auth-people'],
    queryFn: async () => {
      const id = await loadIdentity();
      return call<PersonRow[]>(`/v1/auth/people?companyId=${id.companyId}`);
    },
    retry: false,
  });
  const [form, setForm] = useState<{
    id?: string;
    kind: AdminProvider['kind'];
    label: string;
    issuer: string;
    clientId: string;
    clientSecret: string;
    tenant: string;
    domains: string;
    enabled: boolean;
  } | null>(null);
  const [msg, setMsg] = useState('');
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);
  useEffect(() => setMsg(''), [form?.kind]);
  if (admin.isError) return <div className="text-[13px] text-muted">{t('auth.ownerOnly')}</div>;
  const blank = (kind: AdminProvider['kind']) =>
    setForm({
      kind,
      label: kind === 'google' ? 'Google' : kind === 'microsoft' ? 'Microsoft' : 'SSO',
      issuer: '',
      clientId: '',
      clientSecret: '',
      tenant: kind === 'microsoft' ? 'organizations' : '',
      domains: '',
      enabled: true,
    });
  const save = async () => {
    if (!form) return;
    setMsg('');
    try {
      await call('/v1/auth/providers/admin', {
        method: 'POST',
        body: JSON.stringify({
          ...(form.id ? { id: form.id } : {}),
          kind: form.kind,
          label: form.label,
          ...(form.kind === 'oidc' ? { issuer: form.issuer.trim() } : {}),
          clientId: form.clientId.trim(),
          ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
          ...(form.kind === 'microsoft' && form.tenant ? { tenant: form.tenant.trim() } : {}),
          domains: form.domains
            .split(/[\s,]+/)
            .map((d) => d.trim().toLowerCase())
            .filter(Boolean),
          enabled: form.enabled,
        }),
      });
      setForm(null);
      await qc.invalidateQueries({ queryKey: ['auth-admin'] });
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const makeLink = async (p: PersonRow) => {
    try {
      const r = await call<{ url: string }>('/v1/auth/people/link', {
        method: 'POST',
        body: JSON.stringify({ userId: p.user_id }),
      });
      setLink({ email: p.email, url: r.url });
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const field = (
    label: MessageKey,
    value: string,
    set: (v: string) => void,
    opts: { secret?: boolean; hint?: string } = {},
  ) => (
    <label className="grid gap-1 text-[12px] text-muted">
      {t(label)}
      <input
        dir="ltr"
        type={opts.secret ? 'password' : 'text'}
        autoComplete="off"
        className={input}
        value={value}
        placeholder={opts.hint}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
  return (
    <div className="grid max-w-3xl gap-8 text-[13px]">
      <section className="grid gap-3">
        <div>
          <h2 className="font-semibold">{t('auth.methods')}</h2>
          <p className="text-[12px] text-muted">{t('auth.methodsDesc')}</p>
        </div>
        <div className="flex items-center gap-2 rounded-lg border border-line px-3 py-2">
          <KeyRound size={14} className="text-muted" />
          <span className="font-medium">{t('auth.passwordMethod')}</span>
          <span className="ms-auto text-[12px] text-success">{t('auth.alwaysOn')}</span>
        </div>
        {(admin.data?.providers ?? []).map((p) => (
          <div
            key={p.id}
            className="flex items-center gap-2 rounded-lg border border-line px-3 py-2"
          >
            {p.kind === 'google' ? (
              <GoogleIcon />
            ) : p.kind === 'microsoft' ? (
              <MicrosoftIcon />
            ) : (
              <ShieldCheck size={14} />
            )}
            <span className="font-medium">{p.label}</span>
            <span className="truncate text-[12px] text-subtle" dir="ltr">
              {p.domains.length ? p.domains.join(', ') : p.issuer}
            </span>
            <span className={`ms-auto text-[12px] ${p.enabled ? 'text-success' : 'text-subtle'}`}>
              {p.enabled ? t('auth.on') : t('auth.off')}
            </span>
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 text-[12px] hover:bg-hover"
              onClick={() =>
                setForm({
                  id: p.id,
                  kind: p.kind,
                  label: p.label,
                  issuer: p.issuer,
                  clientId: p.client_id,
                  clientSecret: '',
                  tenant: p.tenant ?? '',
                  domains: p.domains.join(', '),
                  enabled: p.enabled,
                })
              }
            >
              {t('auth.edit')}
            </button>
          </div>
        ))}
        {!form && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="flex h-8 items-center gap-2 rounded-md border border-line px-3 hover:bg-hover"
              onClick={() => blank('google')}
            >
              <GoogleIcon /> + Google
            </button>
            <button
              type="button"
              className="flex h-8 items-center gap-2 rounded-md border border-line px-3 hover:bg-hover"
              onClick={() => blank('microsoft')}
            >
              <MicrosoftIcon /> + Microsoft
            </button>
            <button
              type="button"
              className="flex h-8 items-center gap-2 rounded-md border border-line px-3 hover:bg-hover"
              onClick={() => blank('oidc')}
            >
              <ShieldCheck size={14} /> + SSO (OpenID Connect)
            </button>
          </div>
        )}
        {form && (
          <div className="grid gap-3 rounded-lg border border-line bg-panel p-4">
            <div className="rounded-md bg-hover/60 p-2.5 text-[12px]">
              <div className="mb-1 text-muted">{t('auth.redirectHint')}</div>
              <code dir="ltr" className="select-all break-all font-mono text-[12px]">
                {admin.data?.redirectUri}
              </code>
            </div>
            {field('auth.label', form.label, (v) => setForm({ ...form, label: v }))}
            {form.kind === 'oidc' &&
              field('auth.issuer', form.issuer, (v) => setForm({ ...form, issuer: v }), {
                hint: 'https://your-company.okta.com',
              })}
            {form.kind === 'microsoft' &&
              field('auth.tenant', form.tenant, (v) => setForm({ ...form, tenant: v }), {
                hint: 'organizations / contoso.onmicrosoft.com',
              })}
            {field('auth.clientId', form.clientId, (v) => setForm({ ...form, clientId: v }))}
            {field(
              'auth.clientSecret',
              form.clientSecret,
              (v) => setForm({ ...form, clientSecret: v }),
              {
                secret: true,
                ...(form.id ? { hint: t('auth.keepSecret') } : {}),
              },
            )}
            {field('auth.domains', form.domains, (v) => setForm({ ...form, domains: v }), {
              hint: 'company.co.il',
            })}
            <label className="flex items-center gap-2 text-[12px]">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              {t('auth.enabled')}
            </label>
            {msg && <div className="text-[12px] text-danger">{msg}</div>}
            <div className="flex gap-2">
              <button type="button" className={button} onClick={() => void save()}>
                {t('auth.saveProvider')}
              </button>
              <button
                type="button"
                className="text-[12px] text-muted"
                onClick={() => setForm(null)}
              >
                {t('mod.cancel')}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="grid gap-3">
        <div>
          <h2 className="font-semibold">{t('auth.people')}</h2>
          <p className="text-[12px] text-muted">{t('auth.peopleDesc')}</p>
        </div>
        {link && (
          <div className="grid gap-1 rounded-lg border border-brand/40 bg-brand/5 p-3 text-[12px]">
            <div>{t('auth.linkFor', { email: link.email })}</div>
            <code dir="ltr" className="select-all break-all font-mono">
              {link.url}
            </code>
          </div>
        )}
        <div className="overflow-hidden rounded-lg border border-line">
          {(people.data ?? []).map((p) => (
            <div
              key={p.user_id}
              className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="font-medium">{p.display_name}</div>
                <div className="truncate text-[12px] text-muted" dir="ltr">
                  {p.email}
                </div>
              </div>
              <div className="flex flex-wrap gap-1 text-[11px]">
                {p.has_password && (
                  <span className="rounded bg-hover px-1.5 py-0.5">{t('auth.passwordMethod')}</span>
                )}
                {p.providers.map((x) => (
                  <span key={x} className="rounded bg-hover px-1.5 py-0.5">
                    {x}
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="flex items-center gap-1 rounded border border-line px-2 py-1 text-[12px] hover:bg-hover"
                onClick={() => void makeLink(p)}
              >
                <Link2 size={12} /> {p.has_password ? t('auth.resetLink') : t('auth.inviteLink')}
              </button>
            </div>
          ))}
        </div>
      </section>
      <SignupList />
    </div>
  );
}
