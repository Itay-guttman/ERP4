import { MigrationAssistant } from './MigrationAssistant.tsx';
import { ExcelImport } from './ExcelImport.tsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { readSheet } from 'read-excel-file/browser';
import { command, read } from './finance.ts';
import { Table, button, input } from './ui.tsx';

/**
 * Migration (spec: move from Priority, NetSuite, a CRM or spreadsheets fast). Load rows, pick
 * what they are, check the automatic mapping, dry-run, then import. Re-running is safe: rows are
 * keyed by their source id. The same flow is available to agents as migration.suggest/run.
 */

type Rows = Record<string, string>[];

/** The common targets, in the order a migration usually goes; any command can be used. */
const TARGETS: { command: string; he: string; en: string; key?: string }[] = [
  { command: 'ar.createCustomer', he: 'לקוחות', en: 'Customers' },
  { command: 'ap.createVendor', he: 'ספקים', en: 'Vendors' },
  { command: 'inv.createItem', he: 'פריטים', en: 'Items' },
  { command: 'inv.createWarehouse', he: 'מחסנים', en: 'Warehouses' },
  {
    command: 'ledger.createAccount',
    he: 'חשבונות (מבנה חשבונות)',
    en: 'GL accounts (chart of accounts)',
  },
  { command: 'ar.openingInvoice', he: 'חשבוניות לקוח פתוחות', en: 'Open customer invoices' },
  { command: 'ap.openingBill', he: 'חשבוניות ספק פתוחות', en: 'Open vendor bills' },
  {
    command: 'ar.openingCredit',
    he: 'זכויות פתוחות של לקוחות (קבלות לא מותאמות)',
    en: 'Open customer credits (unapplied receipts)',
  },
  { command: 'inv.openingStock', he: 'יתרות מלאי פתיחה', en: 'Opening stock' },
  {
    command: 'ledger.openingBalances',
    he: 'מאזן בוחן פתיחה (בלי חשבונות בקרה)',
    en: 'Opening trial balance (no control accounts)',
  },
  { command: 'crm.lead.create', he: 'לידים', en: 'Leads' },
  { command: 'crm.opportunity.create', he: 'הזדמנויות', en: 'Opportunities' },
  { command: 'crm.activity.create', he: 'פעילויות', en: 'Activities' },
  { command: 'hr.department.create', he: 'מחלקות', en: 'Departments' },
  { command: 'hr.employee.create', he: 'עובדים', en: 'Employees' },
  { command: 'proj.project.create', he: 'פרויקטים', en: 'Projects' },
  { command: 'fa.asset.create', he: 'רכוש קבוע', en: 'Fixed assets' },
];

/** CSV / TSV (paste from Excel) with quotes; the delimiter is detected from the header. */
export function parseDelimited(text: string): Rows {
  const t = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const first = t.split('\n')[0] ?? '';
  const delim = [',', '\t', ';'].sort(
    (a, b) => first.split(b).length - first.split(a).length,
  )[0] as string;
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i] as string;
    if (q) {
      if (ch === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    out.push(row);
  }
  const [head, ...body] = out.filter((r) => r.some((c) => c.trim() !== ''));
  if (!head) return [];
  const keys = head.map((h, i) => h.trim() || `col${i + 1}`);
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

interface Suggestion {
  fields: string[];
  required: string[];
  mapping: Record<string, string>;
}
interface RunResult {
  dryRun: boolean;
  summary: {
    total: number;
    valid: number;
    created: number;
    replayed: number;
    failed: number;
    updated?: number;
    changed?: number;
    missing?: number;
  };
  errors: { row: number; error?: string }[];
}

export function MigrationPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [source, setSource] = useState('file');
  const [rows, setRows] = useState<Rows>([]);
  const [paste, setPaste] = useState('');
  const [target, setTarget] = useState(TARGETS[0]?.command ?? '');
  const [sug, setSug] = useState<Suggestion | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [constants, setConstants] = useState<Record<string, string>>({});
  const [keyColumn, setKeyColumn] = useState('');
  const [result, setResult] = useState<RunResult | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const jobs = useQuery({
    queryKey: ['mig-jobs'],
    queryFn: () =>
      read<
        {
          id: string;
          source: string;
          target: string;
          total: number;
          created: number;
          replayed: number;
          failed: number;
          ran_at: string;
        }[]
      >('/v1/migration/jobs'),
  });
  const headers = rows[0] ? Object.keys(rows[0]) : [];

  const load = async (data: Rows, tgt = target) => {
    setRows(data);
    setResult(null);
    if (!data[0]) return;
    const s = await command<Suggestion>('migration.suggest', {
      target: tgt,
      headers: Object.keys(data[0]),
    });
    setSug(s);
    setMapping(s.mapping);
    // Documents are keyed by their number (or item + warehouse for stock), so re-imports never post twice.
    const m = s.mapping;
    setKeyColumn(
      m['code'] ??
        m['sku'] ??
        m['sourceDocNo'] ??
        m['vendorInvoiceNo'] ??
        (m['itemId'] && m['warehouseId'] ? `${m['itemId']}+${m['warehouseId']}` : ''),
    );
  };

  const run = async (dryRun: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await command<RunResult>('migration.run', {
        source,
        target,
        mapping: Object.fromEntries(Object.entries(mapping).filter(([, v]) => v)),
        constants: Object.fromEntries(Object.entries(constants).filter(([, v]) => v)),
        ...(keyColumn ? { keyColumn } : {}),
        rows,
        dryRun,
      });
      setResult(r);
      if (!dryRun) void qc.invalidateQueries();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const label = (c: string) => {
    const x = TARGETS.find((y) => y.command === c);
    return x ? (i18n.language === 'he' ? x.he : x.en) : c;
  };

  return (
    <div className="mx-auto max-w-5xl px-8 py-7">
      <h1 className="text-lg font-semibold tracking-tight">{t('mig.title')}</h1>
      <p className="mb-6 text-[13px] text-muted">{t('mig.desc')}</p>

      <MigrationAssistant
        onExcel={() =>
          document.getElementById('excel-import')?.scrollIntoView({ behavior: 'smooth' })
        }
      />
      <div id="excel-import">
        <ExcelImport />
      </div>

      <h2 className="mb-2 text-[13px] font-medium text-muted">{t('xl.manual')}</h2>
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-panel p-4">
        <div className="text-[13px] font-medium">1 · {t('mig.step.source')}</div>
        <div className="flex flex-wrap gap-2">
          {[
            ['file', t('mig.src.file')],
            ['priority', 'Priority'],
            ['netsuite', 'NetSuite'],
            ['salesforce', 'Salesforce'],
            ['hubspot', 'HubSpot'],
          ].map(([k, l]) => (
            <button
              key={k}
              type="button"
              onClick={() => setSource(k as string)}
              className={`h-8 rounded-md border px-3 text-[13px] ${source === k ? 'border-fg bg-secondary font-medium' : 'border-line text-muted hover:bg-hover'}`}
            >
              {l}
            </button>
          ))}
        </div>
        {source === 'priority' && <PriorityConnector />}
        {source === 'netsuite' && <NetSuiteConnector />}
        {source !== 'file' && source !== 'priority' && (
          <div className="text-xs text-muted">{t('mig.exportHint', { system: source })}</div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <label className={`${button} flex cursor-pointer items-center`}>
            {t('mig.upload')}
            <input
              type="file"
              accept=".csv,.tsv,.txt,.xlsx"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setMsg(null);
                const done = (data: Rows) =>
                  void load(data).catch((err: Error) => setMsg(err.message));
                if (f.name.toLowerCase().endsWith('.xlsx')) {
                  void readSheet(f)
                    .then((sheet) => {
                      const [head, ...body] = sheet as unknown as unknown[][];
                      const keys = (head ?? []).map(
                        (h, i) => String(h ?? '').trim() || `col${i + 1}`,
                      );
                      done(
                        body.map((r) =>
                          Object.fromEntries(
                            keys.map((k, i) => [k, r[i] == null ? '' : String(r[i])]),
                          ),
                        ),
                      );
                    })
                    .catch((err: Error) => setMsg(err.message));
                } else void f.text().then((txt) => done(parseDelimited(txt)));
              }}
            />
          </label>
          <span className="text-xs text-subtle">{t('mig.or')}</span>
        </div>
        <textarea
          className={`${input} h-24 py-1.5 font-mono text-xs`}
          dir="ltr"
          placeholder={t('mig.paste')}
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          onBlur={() =>
            paste.trim() &&
            void load(parseDelimited(paste)).catch((err: Error) => setMsg(err.message))
          }
        />
        {rows.length > 0 && (
          <div className="text-xs text-muted">
            {t('mig.loaded', { rows: rows.length, cols: headers.length })}
          </div>
        )}
      </div>

      {rows.length > 0 && (
        <div className="mt-4 flex flex-col gap-3 rounded-lg border border-line bg-panel p-4">
          <div className="text-[13px] font-medium">2 · {t('mig.step.target')}</div>
          <select
            className={`${input} max-w-xs`}
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              setConstants({});
              void load(rows, e.target.value);
            }}
          >
            {TARGETS.map((x) => (
              <option key={x.command} value={x.command}>
                {label(x.command)}
              </option>
            ))}
          </select>
          {sug && (
            <>
              <div className="text-[13px] font-medium">3 · {t('mig.step.map')}</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {sug.fields.map((f) => {
                  const req = sug.required.includes(f);
                  return (
                    <div key={f} className="flex items-center gap-2 text-[13px]">
                      <span
                        dir="ltr"
                        className={`w-32 shrink-0 truncate ${req ? 'font-medium' : 'text-muted'}`}
                      >
                        {f}
                        {req ? ' *' : ''}
                      </span>
                      <select
                        className={`${input} min-w-0 flex-1`}
                        value={mapping[f] ?? ''}
                        onChange={(e) => setMapping({ ...mapping, [f]: e.target.value })}
                      >
                        <option value="">{t('mig.none')}</option>
                        {headers.map((h) => (
                          <option key={h} value={h}>
                            {h}
                          </option>
                        ))}
                      </select>
                      {!mapping[f] && req && (
                        <input
                          className={`${input} w-24`}
                          dir="ltr"
                          placeholder={t('mig.fixed')}
                          value={constants[f] ?? ''}
                          onChange={(e) => setConstants({ ...constants, [f]: e.target.value })}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              <label className="flex items-center gap-2 text-[13px] text-muted">
                {t('mig.key')}
                <select
                  className={input}
                  value={keyColumn}
                  onChange={(e) => setKeyColumn(e.target.value)}
                >
                  <option value="">{t('mig.none')}</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="h-8 rounded-md border border-input px-3 text-[13px] hover:bg-hover"
                  disabled={busy}
                  onClick={() => void run(true)}
                >
                  {t('mig.dry')}
                </button>
                <button
                  type="button"
                  className={button}
                  disabled={busy || !result || result.summary.valid === 0}
                  onClick={() => void run(false)}
                >
                  {t('mig.run', { rows: result?.summary.valid ?? 0 })}
                </button>
              </div>
            </>
          )}
          {msg && <div className="text-[13px] text-danger">{msg}</div>}
          {result && (
            <div className="flex flex-col gap-2">
              <div className="text-[13px]">
                {result.dryRun
                  ? t('mig.dryResult', {
                      valid: result.summary.valid,
                      failed: result.summary.failed,
                    })
                  : t('mig.runResult', {
                      created: result.summary.created,
                      replayed: result.summary.replayed,
                      failed: result.summary.failed,
                    })}
                {!result.dryRun && (result.summary.updated || result.summary.changed)
                  ? ` ${t('mig.delta', { updated: result.summary.updated ?? 0, changed: result.summary.changed ?? 0 })}`
                  : ''}
              </div>
              {result.errors.length > 0 && (
                <Table
                  cols={[t('mig.row'), t('mig.error')]}
                  rows={result.errors.slice(0, 50).map((e) => [
                    e.row,
                    <span key="e" dir="ltr" className="text-xs">
                      {e.error}
                    </span>,
                  ])}
                />
              )}
            </div>
          )}
        </div>
      )}

      <TieOut />

      {(jobs.data ?? []).length > 0 && (
        <div className="mt-6">
          <div className="mb-2 text-[13px] font-medium">{t('mig.history')}</div>
          <Table
            cols={[
              t('mig.when'),
              t('mig.source'),
              t('mig.target'),
              t('mig.created'),
              t('mig.replayed'),
              t('mig.failed'),
            ]}
            rows={(jobs.data ?? []).map((j) => [
              <bdi key="w">{j.ran_at.slice(0, 16).replace('T', ' ')}</bdi>,
              j.source,
              label(j.target),
              j.created,
              j.replayed,
              j.failed,
            ])}
          />
        </div>
      )}
    </div>
  );
}

interface Plan {
  key: string;
  form: string;
  target: string;
  he: string;
  en: string;
}
interface ImportResult {
  read: number;
  dryRun: boolean;
  summary: { valid: number; created: number; replayed: number; failed: number };
  errors: { row: number; error?: string }[];
}

/** Direct connection to Priority's REST API: credentials are entered by the user, stored encrypted. */
function PriorityConnector() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const plans = useQuery({
    queryKey: ['priority-plans'],
    queryFn: () => read<Plan[]>('/v1/priority/plans'),
  });
  // Priority deprecated user/password for the API; a personal access token is the default.
  const [conn, setConn] = useState({ serviceRoot: '', auth: 'token', username: '', secret: '' });
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ImportResult>>({});
  const run = async (plan: string, dryRun: boolean): Promise<ImportResult> => {
    const r = await command<ImportResult>('priority.import', { plan, dryRun });
    setResults((x) => ({ ...x, [plan]: r }));
    if (!dryRun) void qc.invalidateQueries();
    return r;
  };
  const go = async (plan: string, dryRun: boolean) => {
    setBusy(plan);
    setMsg(null);
    try {
      await run(plan, dryRun);
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  /**
   * Everything, in dependency order: each table is checked first and loaded only when the check
   * has no failures; the first problem stops the run (later tables depend on earlier ones).
   */
  const moveAll = async () => {
    setBusy('all');
    let moved = 0;
    try {
      for (const p of plans.data ?? []) {
        const what = i18n.language === 'he' ? p.he : p.en;
        setMsg(t('prio.allStep', { what }));
        const check = await run(p.key, true);
        if (check.summary.failed > 0) {
          setMsg(t('prio.allStopped', { what, failed: check.summary.failed }));
          return;
        }
        const load = await run(p.key, false);
        if (load.summary.failed > 0) {
          setMsg(t('prio.allStopped', { what, failed: load.summary.failed }));
          return;
        }
        moved++;
      }
      setMsg(t('prio.allDone', { n: moved, failed: 0 }));
    } catch (err) {
      setMsg(`${t('prio.allError', { n: moved })} ${(err as Error).message}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-md border border-line p-3">
      <div className="text-xs text-muted">{t('prio.desc')}</div>
      <div className="flex flex-wrap items-end gap-2">
        <input
          className={`${input} min-w-80 flex-1`}
          dir="ltr"
          placeholder="https://<server>/odata/Priority/tabula.ini/<company>/"
          value={conn.serviceRoot}
          onChange={(e) => setConn({ ...conn, serviceRoot: e.target.value })}
        />
        <select
          className={input}
          value={conn.auth}
          onChange={(e) => setConn({ ...conn, auth: e.target.value })}
        >
          <option value="token">{t('prio.token')}</option>
          <option value="basic">{t('prio.basic')}</option>
        </select>
        {conn.auth === 'basic' && (
          <input
            className={input}
            dir="ltr"
            placeholder={t('prio.user')}
            autoComplete="off"
            value={conn.username}
            onChange={(e) => setConn({ ...conn, username: e.target.value })}
          />
        )}
        <input
          className={input}
          dir="ltr"
          type="password"
          autoComplete="new-password"
          placeholder={conn.auth === 'basic' ? t('prio.password') : t('prio.tokenValue')}
          value={conn.secret}
          onChange={(e) => setConn({ ...conn, secret: e.target.value })}
        />
        <button
          type="button"
          className={button}
          disabled={!conn.serviceRoot || !conn.secret || busy !== null}
          onClick={() => {
            setBusy('connect');
            setMsg(null);
            command('priority.connect', {
              serviceRoot: conn.serviceRoot,
              auth: conn.auth,
              ...(conn.auth === 'basic' ? { username: conn.username } : {}),
              secret: conn.secret,
            })
              .then(() => {
                setConnected(true);
                setConn((c) => ({ ...c, secret: '' }));
              })
              .catch((err: Error) => setMsg(err.message))
              .finally(() => setBusy(null));
          }}
        >
          {t('prio.connect')}
        </button>
      </div>
      {connected && <div className="text-xs text-success">{t('prio.connected')}</div>}
      <div className="flex items-center gap-3">
        <button
          type="button"
          className={button}
          disabled={busy !== null || !(plans.data ?? []).length}
          onClick={() => void moveAll()}
        >
          {t('prio.all')}
        </button>
      </div>
      {msg && <div className="text-[13px] text-danger">{msg}</div>}
      <Table
        cols={[t('prio.what'), 'Priority', t('prio.result'), '']}
        rows={(plans.data ?? []).map((p) => {
          const r = results[p.key];
          return [
            i18n.language === 'he' ? p.he : p.en,
            <bdi key="f" className="font-mono text-xs">
              {p.form}
            </bdi>,
            r
              ? r.dryRun
                ? t('prio.checked', {
                    read: r.read,
                    valid: r.summary.valid,
                    failed: r.summary.failed,
                  })
                : t('mig.runResult', {
                    created: r.summary.created,
                    replayed: r.summary.replayed,
                    failed: r.summary.failed,
                  })
              : '',
            <span key="a" className="flex gap-2">
              <button
                type="button"
                className="text-[13px] text-muted hover:text-fg"
                disabled={busy !== null}
                onClick={() => void go(p.key, true)}
              >
                {t('mig.dry')}
              </button>
              <button
                type="button"
                className="text-[13px] text-brand"
                disabled={busy !== null || !r}
                onClick={() => void go(p.key, false)}
              >
                {t('prio.import')}
              </button>
            </span>,
          ];
        })}
      />
    </div>
  );
}

/** NetSuite: OAuth 2.0 client credentials (certificate), then SuiteQL imports. CSV still works below. */
function NetSuiteConnector() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const plans = useQuery({
    queryKey: ['netsuite-plans'],
    queryFn: () => read<(Plan & { table: string })[]>('/v1/netsuite/plans'),
  });
  const [conn, setConn] = useState({
    accountId: '',
    clientId: '',
    certificateId: '',
    algorithm: 'PS256',
    privateKey: '',
  });
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ImportResult>>({});
  const go = async (plan: string, dryRun: boolean) => {
    setBusy(plan);
    setMsg(null);
    try {
      const r = await command<ImportResult>('netsuite.import', { plan, dryRun });
      setResults((x) => ({ ...x, [plan]: r }));
      if (!dryRun) void qc.invalidateQueries();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const ready = conn.accountId && conn.clientId && conn.certificateId && conn.privateKey;
  return (
    <div className="flex flex-col gap-3 rounded-md border border-line p-3">
      <div className="text-xs text-muted">{t('ns.desc')}</div>
      <div className="flex flex-wrap items-end gap-2">
        <input
          className={input}
          dir="ltr"
          placeholder={t('ns.account')}
          value={conn.accountId}
          onChange={(e) => setConn({ ...conn, accountId: e.target.value })}
        />
        <input
          className={input}
          dir="ltr"
          placeholder={t('ns.client')}
          autoComplete="off"
          value={conn.clientId}
          onChange={(e) => setConn({ ...conn, clientId: e.target.value })}
        />
        <input
          className={input}
          dir="ltr"
          placeholder={t('ns.cert')}
          autoComplete="off"
          value={conn.certificateId}
          onChange={(e) => setConn({ ...conn, certificateId: e.target.value })}
        />
        <select
          className={input}
          value={conn.algorithm}
          onChange={(e) => setConn({ ...conn, algorithm: e.target.value })}
        >
          <option value="PS256">RSA (PS256)</option>
          <option value="ES256">EC (ES256)</option>
        </select>
      </div>
      <textarea
        className={`${input} h-24 font-mono text-xs`}
        dir="ltr"
        placeholder="-----BEGIN PRIVATE KEY-----"
        autoComplete="off"
        value={conn.privateKey}
        onChange={(e) => setConn({ ...conn, privateKey: e.target.value })}
      />
      <div>
        <button
          type="button"
          className={button}
          disabled={!ready || busy !== null}
          onClick={() => {
            setBusy('connect');
            setMsg(null);
            command('netsuite.connect', conn)
              .then(() => {
                setConnected(true);
                setConn((c) => ({ ...c, privateKey: '' }));
              })
              .catch((err: Error) => setMsg(err.message))
              .finally(() => setBusy(null));
          }}
        >
          {t('prio.connect')}
        </button>
      </div>
      {connected && <div className="text-xs text-success">{t('ns.connected')}</div>}
      {msg && <div className="text-[13px] text-danger">{msg}</div>}
      <Table
        cols={[t('prio.what'), 'NetSuite', t('prio.result'), '']}
        rows={(plans.data ?? []).map((p) => {
          const r = results[p.key];
          return [
            i18n.language === 'he' ? p.he : p.en,
            <bdi key="f" className="font-mono text-xs">
              {p.table}
            </bdi>,
            r
              ? r.dryRun
                ? t('prio.checked', {
                    read: r.read,
                    valid: r.summary.valid,
                    failed: r.summary.failed,
                  })
                : t('mig.runResult', {
                    created: r.summary.created,
                    replayed: r.summary.replayed,
                    failed: r.summary.failed,
                  })
              : '',
            <span key="a" className="flex gap-2">
              <button
                type="button"
                className="text-[13px] text-muted hover:text-fg"
                disabled={busy !== null}
                onClick={() => void go(p.key, true)}
              >
                {t('mig.dry')}
              </button>
              <button
                type="button"
                className="text-[13px] text-brand"
                disabled={busy !== null || !r}
                onClick={() => void go(p.key, false)}
              >
                {t('prio.import')}
              </button>
            </span>,
          ];
        })}
      />
    </div>
  );
}

/** The migration tie-out: opening clearing at zero and subledgers equal to the GL. */
function TieOut() {
  const { t } = useTranslation();
  const q = useQuery({
    queryKey: ['tie-out'],
    queryFn: () =>
      read<{
        openingClearing: string;
        ar: { gl: string; subledger: string; difference: string };
        ap: { gl: string; subledger: string; difference: string };
        stock: { valuation: string; gl: string; difference: string } | null;
      }>('/v1/migration/tie-out'),
  });
  const d = q.data;
  if (!d) return null;
  const okv = (v: string) => Number(v) === 0;
  const row = (label: string, a: string, b: string, diff: string) => [
    label,
    <bdi key="a" className="tabular-nums">
      {a}
    </bdi>,
    <bdi key="b" className="tabular-nums">
      {b}
    </bdi>,
    <span key="d" className={okv(diff) ? 'text-success' : 'text-danger'}>
      {okv(diff) ? '✓' : diff}
    </span>,
  ];
  return (
    <div className="mt-6">
      <div className="mb-1 text-[13px] font-medium">{t('mig.tie.title')}</div>
      <div className="mb-2 text-xs text-muted">{t('mig.tie.desc')}</div>
      <Table
        cols={[t('mig.tie.check'), t('mig.tie.gl'), t('mig.tie.sub'), t('mig.tie.diff')]}
        rows={[
          row(t('mig.tie.clearing'), d.openingClearing, '0.00', d.openingClearing),
          row(t('mig.tie.ar'), d.ar.gl, d.ar.subledger, d.ar.difference),
          row(t('mig.tie.ap'), d.ap.gl, d.ap.subledger, d.ap.difference),
          ...(d.stock
            ? [row(t('mig.tie.stock'), d.stock.gl, d.stock.valuation, d.stock.difference)]
            : []),
        ]}
      />
    </div>
  );
}
