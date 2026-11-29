import { PlatformBilling } from './PlatformBilling.tsx';
import { LoginSettings } from './Login.tsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { applyLocale } from './i18n.ts';
import { useTheme } from './theme.ts';
import { priorityKeysEnabled, setPriorityKeys } from './shortcuts.ts';
import { call, command, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { Table, Tabs, button, input } from './ui.tsx';
import { useUiModules } from './ModulePages.tsx';
import { RegulationPanel } from './RegulationPanel.tsx';
import { AiSettingsPanel } from './AiSettingsPanel.tsx';

interface Catalog {
  commands: { name: string; module: string; summary: string }[];
  queries: {
    name: string;
    module: string;
    summary: string;
    path: string;
    params: {
      properties?: Record<string, { type?: string; format?: string }>;
      required?: string[];
    };
  }[];
}

const useCatalog = () =>
  useQuery({ queryKey: ['catalog'], queryFn: () => call<Catalog>('/v1/catalog') });

/** Reports: every query in the catalog, with its parameters and a result table. */
export function ReportsPage() {
  const { t } = useTranslation();
  const cat = useCatalog();
  const [name, setName] = useState('ledger.trialBalance');
  const [params, setParams] = useState<Record<string, string>>({});
  const [result, setResult] = useState<unknown>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const q = cat.data?.queries.find((x) => x.name === name);
  const fields = Object.entries(q?.params.properties ?? {}).filter(([k]) => k !== 'companyId');
  const groups = new Map<string, Catalog['queries']>();
  for (const x of cat.data?.queries ?? [])
    groups.set(x.module, [...(groups.get(x.module) ?? []), x]);

  const rows: Record<string, unknown>[] | null = Array.isArray(result)
    ? (result as Record<string, unknown>[])
    : result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)
      ? (result as { rows: Record<string, unknown>[] }).rows
      : null;
  const extras =
    result && typeof result === 'object' && !Array.isArray(result)
      ? Object.entries(result as Record<string, unknown>).filter(([, v]) => typeof v !== 'object')
      : [];
  const cols = rows?.length
    ? Object.keys(rows[0] as object).filter((k) => !k.endsWith('_id') && k !== 'id')
    : [];

  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <h1 className="text-lg font-semibold tracking-tight">{t('rep.title')}</h1>
      <p className="mb-5 text-[13px] text-muted">{t('rep.desc')}</p>
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-3">
        <div className="flex flex-wrap items-end gap-2">
          <select
            className={input}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setParams({});
              setResult(null);
            }}
          >
            {[...groups.entries()].map(([mod, list]) => (
              <optgroup key={mod} label={mod}>
                {list.map((x) => (
                  <option key={x.name} value={x.name}>
                    {x.summary}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {fields.map(([k, s]) => (
            <label key={k} className="flex items-center gap-2 text-[13px] text-muted">
              {k}
              <input
                type={s.format === 'date' ? 'date' : 'text'}
                dir="ltr"
                className={input}
                value={params[k] ?? ''}
                onChange={(e) => setParams({ ...params, [k]: e.target.value })}
              />
            </label>
          ))}
          <button
            type="button"
            className={button}
            onClick={() => {
              setMsg(null);
              const p = Object.fromEntries(Object.entries(params).filter(([, v]) => v));
              read<unknown>(`/v1/queries/${name}`, p)
                .then(setResult)
                .catch((err: Error) => setMsg(err.message));
            }}
          >
            {t('rep.run')}
          </button>
        </div>
        <div dir="ltr" className="text-xs text-subtle">
          GET {q?.path} · MCP: {name.replace(/\./g, '_')}
        </div>
      </div>
      {msg && <div className="mt-3 text-[13px] text-danger">{msg}</div>}
      {extras.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-5 text-[13px] text-muted">
          {extras.map(([k, v]) => (
            <span key={k}>
              {k}: <bdi className="text-fg">{String(v)}</bdi>
            </span>
          ))}
        </div>
      )}
      {rows && (
        <div className="mt-4">
          <Table
            cols={cols}
            rows={rows.map((r) => cols.map((c) => <bdi key={c}>{String(r[c] ?? '')}</bdi>))}
          />
        </div>
      )}
    </div>
  );
}

interface Token {
  id: string;
  name: string;
  token_prefix: string;
  can_write: boolean;
  commands: string[] | null;
  instructions: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** AI workers: named agents with their own permissions, connected over MCP or the API. */
export function AiWorkersPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const cat = useCatalog();
  const tokens = useQuery({
    queryKey: ['tokens'],
    queryFn: () => call<Token[]>('/v1/agents/tokens'),
  });
  const [form, setForm] = useState({
    name: '',
    instructions: '',
    write: false,
    approval: false,
    commands: [] as string[],
  });
  const [created, setCreated] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const origin = window.location.origin.replace(':5173', ':3000');
  const snippet = (token: string) =>
    JSON.stringify(
      {
        mcpServers: {
          erp4: {
            type: 'http',
            url: `${origin}/mcp`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    );
  return (
    <div className="mx-auto max-w-5xl px-8 py-7">
      <h1 className="text-lg font-semibold tracking-tight">{t('ai.title')}</h1>
      <p className="mb-5 text-[13px] text-muted">{t('ai.desc')}</p>
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="text-[13px] font-medium">{t('ai.new')}</div>
        <input
          className={input}
          placeholder={t('ai.name')}
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <textarea
          className={`${input} h-20 py-1.5`}
          placeholder={t('ai.instructions')}
          value={form.instructions}
          onChange={(e) => setForm({ ...form, instructions: e.target.value })}
        />
        <label className="flex items-center gap-2 text-[13px]">
          <input
            type="checkbox"
            checked={form.write}
            onChange={(e) => setForm({ ...form, write: e.target.checked })}
          />
          {t('ai.write')}
        </label>
        {form.write && (
          <label className="flex items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              checked={form.approval}
              onChange={(e) => setForm({ ...form, approval: e.target.checked })}
            />
            {t('ai.approval')}
          </label>
        )}
        {form.write && (
          <select
            multiple
            className={`${input} h-40 py-1`}
            dir="ltr"
            value={form.commands}
            onChange={(e) =>
              setForm({ ...form, commands: [...e.target.selectedOptions].map((o) => o.value) })
            }
          >
            {(cat.data?.commands ?? []).map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} — {c.summary}
              </option>
            ))}
          </select>
        )}
        {form.write && <div className="text-xs text-muted">{t('ai.commandsHint')}</div>}
        <div>
          <button
            type="button"
            className={button}
            disabled={!form.name}
            onClick={() => {
              setMsg(null);
              void loadIdentity().then((id) =>
                call<{ token: string }>('/v1/agents/tokens', {
                  method: 'POST',
                  body: JSON.stringify({
                    name: form.name,
                    companyIds: [id.companyId],
                    write: form.write,
                    ...(form.write && form.approval ? { writeMode: 'approval' } : {}),
                    ...(form.write && form.commands.length ? { commands: form.commands } : {}),
                    ...(form.instructions ? { instructions: form.instructions } : {}),
                  }),
                })
                  .then((r) => {
                    setCreated(r.token);
                    setForm({
                      name: '',
                      instructions: '',
                      write: false,
                      approval: false,
                      commands: [],
                    });
                    void qc.invalidateQueries({ queryKey: ['tokens'] });
                  })
                  .catch((err: Error) => setMsg(err.message)),
              );
            }}
          >
            {t('ai.create')}
          </button>
        </div>
        {msg && <div className="text-[13px] text-danger">{msg}</div>}
      </div>
      {created && (
        <div className="mt-4 rounded-lg border border-line bg-panel p-3">
          <div className="text-[13px] font-medium">{t('ai.once')}</div>
          <pre dir="ltr" className="mt-2 overflow-x-auto rounded-md bg-ink p-3 text-xs">
            {snippet(created)}
          </pre>
        </div>
      )}
      <div className="mt-5">
        <Table
          cols={[t('ai.name'), t('ai.access'), t('ai.lastUsed'), '']}
          rows={(tokens.data ?? []).map((k) => [
            <span key="n">
              {k.name} <bdi className="text-xs text-subtle">{k.token_prefix}…</bdi>
            </span>,
            k.revoked_at
              ? t('ai.revoked')
              : k.can_write
                ? k.commands
                  ? `${t('ai.writeSome')} (${k.commands.length})`
                  : t('ai.writeAll')
                : t('ai.readOnly'),
            <bdi key="l">{k.last_used_at?.slice(0, 16).replace('T', ' ') ?? '—'}</bdi>,
            k.revoked_at ? (
              ''
            ) : (
              <button
                key="r"
                type="button"
                className="text-[13px] text-danger"
                onClick={() =>
                  void call(`/v1/agents/tokens/${k.id}/revoke`, { method: 'POST' }).then(() =>
                    qc.invalidateQueries({ queryKey: ['tokens'] }),
                  )
                }
              >
                {t('ai.revoke')}
              </button>
            ),
          ])}
        />
      </div>
      <AgentGovernance />
    </div>
  );
}

interface ApprovalTask {
  id: string;
  token_name: string;
  command: string;
  input: Record<string, unknown>;
  status: string;
  error: string | null;
  created_at: string;
}
interface AgentAction {
  id: string;
  token_name: string;
  command: string;
  record_id: string | null;
  can_undo: boolean;
  undone_at: string | null;
  created_at: string;
}

/** What agents asked to do (approve or reject) and what they did (undo). */
function AgentGovernance() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const tasks = useQuery({
    queryKey: ['approvals'],
    queryFn: () => read<ApprovalTask[]>('/v1/approvals'),
  });
  const actions = useQuery({
    queryKey: ['agent-actions'],
    queryFn: () => read<AgentAction[]>('/v1/agents/actions'),
  });
  const [msg, setMsg] = useState<string | null>(null);
  const act = (path: string) => {
    setMsg(null);
    void call(path, { method: 'POST' })
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['approvals'] });
        void qc.invalidateQueries({ queryKey: ['agent-actions'] });
        void qc.invalidateQueries({ queryKey: ['entity'] });
      })
      .catch((err: Error) => setMsg(err.message));
  };
  const when = (iso: string) => <bdi>{iso.slice(0, 16).replace('T', ' ')}</bdi>;
  const pending = (tasks.data ?? []).filter((x) => x.status === 'pending');
  return (
    <div className="mt-8 flex flex-col gap-6">
      {msg && <div className="text-[13px] text-danger">{msg}</div>}
      <section>
        <h2 className="mb-2 text-[13px] font-medium">
          {t('ai.pending')} {pending.length ? `(${pending.length})` : ''}
        </h2>
        {(tasks.data ?? []).length ? (
          <Table
            cols={[t('ai.agent'), t('ai.action'), t('ai.details'), t('ai.status'), '']}
            rows={(tasks.data ?? []).map((x) => [
              x.token_name,
              <bdi key="c" dir="ltr" className="font-mono text-xs">
                {x.command}
              </bdi>,
              <bdi key="i" dir="ltr" className="block max-w-xs truncate text-xs text-muted">
                {JSON.stringify(x.input)}
              </bdi>,
              x.status === 'failed'
                ? `${t('ai.st.failed')}: ${x.error ?? ''}`
                : t(`ai.st.${x.status}` as 'ai.st.pending'),
              x.status === 'pending' ? (
                <span key="a" className="flex gap-2">
                  <button
                    type="button"
                    className="text-[13px] text-success"
                    onClick={() => act(`/v1/approvals/${x.id}/approve`)}
                  >
                    {t('ai.approve')}
                  </button>
                  <button
                    type="button"
                    className="text-[13px] text-danger"
                    onClick={() => act(`/v1/approvals/${x.id}/reject`)}
                  >
                    {t('ai.reject')}
                  </button>
                </span>
              ) : (
                when(x.created_at)
              ),
            ])}
          />
        ) : (
          <div className="text-[13px] text-muted">{t('ai.noPending')}</div>
        )}
      </section>
      <section>
        <h2 className="mb-2 text-[13px] font-medium">{t('ai.actions')}</h2>
        {(actions.data ?? []).length ? (
          <Table
            cols={[t('ai.agent'), t('ai.action'), t('ai.when'), '']}
            rows={(actions.data ?? []).map((x) => [
              x.token_name,
              <bdi key="c" dir="ltr" className="font-mono text-xs">
                {x.command}
              </bdi>,
              when(x.created_at),
              x.undone_at ? (
                t('ai.undone')
              ) : x.can_undo ? (
                <button
                  key="u"
                  type="button"
                  className="text-[13px] text-brand"
                  onClick={() => act(`/v1/agents/actions/${x.id}/undo`)}
                >
                  {t('ai.undo')}
                </button>
              ) : (
                ''
              ),
            ])}
          />
        ) : (
          <div className="text-[13px] text-muted">{t('ai.noActions')}</div>
        )}
      </section>
    </div>
  );
}

/** Settings: company, appearance, and the developer surface (API, OpenAPI, MCP). */
export type SettingsTab = 'general' | 'login' | 'ai' | 'regulation' | 'developers' | 'billing';
export function SettingsPage({ initialTab = 'general' }: { initialTab?: SettingsTab }) {
  const { t, i18n } = useTranslation();
  const [theme, toggleTheme] = useTheme();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => call<{ userId: string; companyIds: string[] }>('/v1/me'),
  });
  const companies = useQuery({
    queryKey: ['companies'],
    queryFn: () =>
      read<
        {
          id: string;
          code: string;
          name_he: string;
          name_en: string;
          functional_currency: string;
        }[]
      >('/v1/core/companies'),
  });
  const cat = useCatalog();
  const ui = useUiModules();
  const [keys, setKeys] = useState(priorityKeysEnabled());
  const origin = window.location.origin.replace(':5173', ':3000');
  return (
    <div className="mx-auto max-w-4xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('set.title')}</h1>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['general', t('set.general')],
          ['login', t('set.login')],
          ['ai', t('set.ai')],
          ['regulation', t('set.regulation')],
          ['developers', t('set.developers')],
          ['billing', t('set.billing')],
        ]}
      />
      {tab === 'general' && (
        <div className="flex flex-col gap-4">
          <MenuCard />
          <LicenseCard />
          <Table
            cols={[t('set.company'), t('set.currency')]}
            rows={(companies.data ?? []).map((c) => [
              i18n.language === 'he' ? c.name_he : c.name_en,
              c.functional_currency,
            ])}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover"
              onClick={toggleTheme}
            >
              {t(theme === 'dark' ? 'theme.light' : 'theme.dark')}
            </button>
            <button
              type="button"
              className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover"
              onClick={() => applyLocale(i18n.language === 'he' ? 'en' : 'he')}
            >
              {t('lang.toggle')}
            </button>
          </div>
          <label className="flex items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              checked={keys}
              onChange={(e) => {
                setPriorityKeys(e.target.checked);
                setKeys(e.target.checked);
              }}
            />
            {t('set.priorityKeys')}{' '}
            <kbd className="rounded border border-line px-1 font-mono text-[11px]">F1</kbd>
          </label>
          <div dir="ltr" className="text-xs text-subtle">
            user {me.data?.userId}
          </div>
        </div>
      )}
      {tab === 'login' && <LoginSettings />}
      {tab === 'billing' && <PlatformBilling />}
      {tab === 'ai' && <AiSettingsPanel />}
      {tab === 'regulation' && <RegulationPanel />}
      {tab === 'developers' && (
        <div className="flex flex-col gap-3 text-[13px]">
          <p className="text-muted">{t('set.devDesc')}</p>
          <div
            dir="ltr"
            className="rounded-lg border border-line bg-panel p-3 font-mono text-xs leading-6"
          >
            <div>REST · POST {origin}/v1/commands/&lt;name&gt; (Idempotency-Key)</div>
            <div>REST · GET {origin}/v1/queries/&lt;name&gt;?companyId=…</div>
            <div>OpenAPI · GET {origin}/v1/openapi.json</div>
            <div>Catalog · GET {origin}/v1/catalog</div>
            <div>MCP · POST {origin}/mcp (Authorization: Bearer erp4_…)</div>
            <div>Who am I · GET {origin}/v1/me</div>
          </div>
          <div className="text-muted">
            {t('set.counts', {
              commands: cat.data?.commands.length ?? 0,
              queries: cat.data?.queries.length ?? 0,
              modules: ui.data?.modules.length ?? 0,
            })}
          </div>
        </div>
      )}
    </div>
  );
}

interface LicenseInfo {
  mode: 'dev' | 'enforced';
  state: 'valid' | 'grace' | 'lapsed' | 'missing' | 'invalid';
  reason?: string;
  org?: string;
  features: string[];
  expiresAt?: string;
  graceUntil?: string;
}

/** The installation's ERP4 Custom license: status, and an owner can paste a new key. */
function LicenseCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const lic = useQuery({ queryKey: ['license'], queryFn: () => call<LicenseInfo>('/v1/license') });
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const l = lic.data;
  if (!l) return null;
  return (
    <div className="rounded-lg border border-line p-4 text-[13px]">
      <div className="mb-1 font-medium">{t('lic.title')}</div>
      <div className="text-muted">
        {l.mode === 'dev' && l.state === 'missing'
          ? t('lic.dev')
          : t(`lic.state.${l.state}` as 'lic.state.valid', {
              org: l.org ?? '',
              date: l.expiresAt ?? '',
              grace: l.graceUntil ?? '',
            })}
        {l.reason ? ` (${l.reason})` : ''}
      </div>
      {l.features.length > 0 && (
        <div className="mt-1 text-xs text-muted" dir="ltr">
          {l.features.join(', ')}
        </div>
      )}
      <form
        className="mt-3 flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          setMsg(null);
          try {
            await call('/v1/license', { method: 'PUT', body: JSON.stringify({ key }) });
            setKey('');
            void qc.invalidateQueries({ queryKey: ['license'] });
          } catch (err) {
            setMsg((err as Error).message);
          }
        }}
      >
        <input
          dir="ltr"
          className={`${input} flex-1`}
          value={key}
          placeholder="ERP4-1...."
          onChange={(e) => setKey(e.target.value)}
        />
        <button type="submit" className={button} disabled={key.length < 10}>
          {t('lic.install')}
        </button>
      </form>
      {msg && <div className="mt-1 text-xs text-red-500">{msg}</div>}
      <div className="mt-2 text-xs text-muted">{t('lic.promise')}</div>
    </div>
  );
}

const MENU_ITEMS = {
  erp: [
    'nav.finance',
    'nav.purchasing',
    'nav.import',
    'nav.inventory',
    'nav.sales',
    'nav.assembly',
    'nav.manufacturing',
    'nav.contracts',
    'nav.crm',
    'nav.hr',
    'nav.projects',
    'nav.assets',
    'nav.dashboards',
    'nav.reports',
  ],
  build: ['nav.tables', 'nav.aiWorkers', 'nav.connections', 'nav.migrate'],
};

/** Which modules the menu shows, for the whole company (hiding never deletes data). */
function MenuCard() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const views = useQuery({
    queryKey: ['ui-views'],
    queryFn: () => read<{ view: string; hidden?: string[] }[]>('/v1/ui/views'),
  });
  const hidden = views.data?.find((v) => v.view === 'menu')?.hidden ?? [];
  const items = [...MENU_ITEMS.erp, ...MENU_ITEMS.build];
  const toggle = (key: string) =>
    void command('ui.setHidden', {
      view: 'menu',
      hidden: hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key],
    }).then(() => qc.invalidateQueries({ queryKey: ['ui-views'] }));
  return (
    <div className="rounded-lg border border-line p-4 text-[13px]">
      <div className="mb-1 font-medium">{t('set.menu')}</div>
      <div className="mb-2 text-xs text-muted">{t('set.menuHint')}</div>
      <div className="grid grid-cols-2 gap-1 md:grid-cols-3">
        {items.map((k) => (
          <label key={k} className="flex items-center gap-2">
            <input type="checkbox" checked={!hidden.includes(k)} onChange={() => toggle(k)} />
            {t(k as 'nav.sales')}
          </label>
        ))}
      </div>
    </div>
  );
}
