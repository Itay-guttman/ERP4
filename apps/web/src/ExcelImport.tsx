import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import readXlsxFile from 'read-excel-file/browser';
import { CheckCircle2, CircleDashed, FileSpreadsheet, Upload } from 'lucide-react';
import { call, command, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { button, input } from './ui.tsx';

/**
 * Migration from Excel, no API needed (Itay, 29.11.2026): ERP4 lists what to export from the old
 * system, the user drops the workbooks here, ERP4 recognizes every sheet and maps its columns,
 * checks every row (nothing is written), then loads all sheets in the right order. Re-loading
 * never duplicates (source keys), and the tie-out report proves the balances.
 */

type Cell = string | number | boolean | Date | null;
interface Sheet {
  id: string;
  name: string;
  headers: string[];
  rows: Record<string, string>[];
}
interface Detected {
  sheet: string;
  target: string | null;
  confidence: number;
  mapping: Record<string, string>;
  missing: string[];
  keyColumn: string | null;
  defaults: Record<string, unknown>;
  order: number;
  fields: string[];
  required: string[];
}
interface RunResult {
  summary: { total: number; valid: number; created: number; replayed: number; failed: number };
  errors: { row: number; message: string }[];
}
interface Guide {
  sources: { key: string; he: string; en: string }[];
  steps: {
    target: string;
    required: boolean;
    he: string;
    en: string;
    name: { he: string; en: string } | null;
  }[];
}

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const text = (c: Cell): string =>
  c === null || c === undefined ? '' : c instanceof Date ? ymd(c) : String(c).trim();

/** The header row: within the first rows, the one with the most filled text cells (reports often start with titles). */
function toSheet(id: string, name: string, data: Cell[][]): Sheet | null {
  let headerAt = 0;
  let best = -1;
  for (let i = 0; i < Math.min(10, data.length); i++) {
    const filled = (data[i] ?? []).filter((c) => typeof c === 'string' && c.trim()).length;
    if (filled > best) {
      best = filled;
      headerAt = i;
    }
  }
  const raw = (data[headerAt] ?? []).map(text);
  const headers = raw.map((h, i) => h || `col${i + 1}`);
  const rows = data
    .slice(headerAt + 1)
    .map((r) => Object.fromEntries(headers.map((h, i) => [h, text(r[i] ?? null)])))
    .filter((r) => Object.values(r).some((v) => v !== ''));
  return rows.length ? { id, name, headers, rows } : null;
}

/** CSV with quotes: separators and line breaks inside "…" stay in the cell; "" is a quote. */
export function parseCsv(content: string, sep: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const s = content.replace(/^\ufeff/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((c) => c.trim())) out.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) out.push(row);
  return out;
}

async function readFile(file: File): Promise<Sheet[]> {
  if (/\.(csv|txt)$/i.test(file.name)) {
    const content = await file.text();
    const first = content.split('\n')[0] ?? '';
    const sep = first.includes('\t') ? '\t' : first.includes(';') ? ';' : ',';
    const data = parseCsv(content, sep);
    const s = toSheet(file.name, file.name.replace(/\.\w+$/, ''), data);
    return s ? [s] : [];
  }
  const sheets = (await readXlsxFile(file)) as { sheet: string; data: Cell[][] }[];
  return sheets
    .map((s) =>
      toSheet(
        `${file.name}:${s.sheet}`,
        sheets.length > 1 ? s.sheet : `${file.name.replace(/\.\w+$/, '')} ${s.sheet}`,
        s.data,
      ),
    )
    .filter((s): s is Sheet => Boolean(s));
}

export function ExcelImport() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const qc = useQueryClient();
  const [source, setSource] = useState('priority');
  const guide = useQuery({
    queryKey: ['mig-guide', source],
    queryFn: () => read<Guide>('/v1/migration/guide', { source }),
  });
  const companies = useQuery({
    queryKey: ['companies'],
    queryFn: () => read<{ id: string; functional_currency: string }[]>('/v1/core/companies'),
  });
  const who = useQuery({ queryKey: ['identity'], queryFn: loadIdentity });
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [detected, setDetected] = useState<Record<string, Detected>>({});
  const [targets, setTargets] = useState<
    { command: string; he: string; en: string; order: number }[]
  >([]);
  const [cutover, setCutover] = useState(ymd(new Date()));
  const [results, setResults] = useState<Record<string, { dry: boolean; r: RunResult }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);

  const detect = async (list: Sheet[]) => {
    const r = await fetchDetect(list);
    setTargets(r.targets);
    setDetected((d) => ({
      ...d,
      ...Object.fromEntries(list.map((s, i) => [s.id, r.sheets[i] as Detected])),
    }));
  };

  const onFiles = async (files: FileList | File[]) => {
    setMsg(null);
    setBusy('read');
    try {
      const all = (await Promise.all([...files].map(readFile))).flat();
      if (!all.length) {
        setMsg(t('xl.noData'));
        return;
      }
      setSheets((cur) => [...cur.filter((s) => !all.some((a) => a.id === s.id)), ...all]);
      setResults({});
      await detect(all);
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setTarget = async (s: Sheet, target: string) => {
    const r = await command<{
      fields: string[];
      required: string[];
      mapping: Record<string, string>;
    }>('migration.suggest', { target, headers: s.headers });
    setResults({});
    setDetected((d) => ({
      ...d,
      [s.id]: {
        ...(d[s.id] as Detected),
        target: target || null,
        mapping: r.mapping,
        fields: r.fields,
        required: r.required,
        missing: r.required.filter((f) => !r.mapping[f]),
        order: targets.find((x) => x.command === target)?.order ?? 99,
        confidence: 1,
      },
    }));
  };
  /** The user corrects a column: which column of the sheet fills this field. */
  const setColumn = (s: Sheet, field: string, header: string) => {
    setResults({});
    setDetected((d) => {
      const cur = d[s.id] as Detected;
      const mapping = Object.fromEntries(
        Object.entries({ ...cur.mapping, [field]: header }).filter(([, v]) => v),
      );
      return {
        ...d,
        [s.id]: { ...cur, mapping, missing: cur.required.filter((f) => !mapping[f]) },
      };
    });
  };

  // The company being imported into (not simply the first one listed).
  const functional =
    companies.data?.find((c) => c.id === who.data?.companyId)?.functional_currency ??
    companies.data?.[0]?.functional_currency ??
    'ILS';
  /** Fixed values for required fields the sheet does not have; shown to the user. */
  const constantsFor = (d: Detected): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d.defaults)) if (!d.mapping[k]) c[k] = v;
    for (const f of d.fields) {
      if (d.mapping[f]) continue;
      if (f === 'currency') c[f] = functional;
      if (['date', 'postingDate'].includes(f)) c[f] = cutover;
    }
    if (d.target === 'ledger.openingBalances') c['date'] = cutover;
    return c;
  };

  const ordered = sheets
    .map((s) => ({ s, d: detected[s.id] }))
    .filter((x): x is { s: Sheet; d: Detected } => Boolean(x.d?.target))
    .sort((a, b) => a.d.order - b.d.order);

  /** Codes that a sheet creates, by the kind of record other sheets refer to. */
  const CREATES: Record<string, { what: string; field: string }> = {
    'ar.createCustomer': { what: 'customer', field: 'code' },
    'ap.createVendor': { what: 'vendor', field: 'code' },
    'inv.createItem': { what: 'item', field: 'sku' },
    'inv.createWarehouse': { what: 'warehouse', field: 'code' },
    'hr.department.create': { what: 'department', field: 'name' },
    'hr.employee.create': { what: 'employee', field: 'employee_no' },
    'proj.project.create': { what: 'project', field: 'code' },
  };
  const runAll = async (dryRun: boolean) => {
    setMsg(null);
    if (dryRun) setResults({});
    const coming: Record<string, string[]> = {};
    for (const { s, d } of ordered) {
      setBusy(s.id);
      try {
        const total: RunResult = {
          summary: { total: 0, valid: 0, created: 0, replayed: 0, failed: 0 },
          errors: [],
        };
        const aggregate = d.target === 'ledger.openingBalances';
        const step = aggregate ? s.rows.length : 5000;
        for (let i = 0; i < s.rows.length; i += step) {
          const r = await command<RunResult>('migration.run', {
            source: `excel:${source}`,
            target: d.target,
            mapping: Object.fromEntries(Object.entries(d.mapping).filter(([, v]) => v)),
            constants: constantsFor(d),
            ...(d.keyColumn ? { keyColumn: d.keyColumn } : {}),
            rows: s.rows.slice(i, i + step),
            dryRun,
            ...(dryRun ? { coming } : {}),
          });
          for (const k of Object.keys(total.summary) as (keyof RunResult['summary'])[])
            total.summary[k] += r.summary[k];
          total.errors.push(...r.errors.map((e) => ({ ...e, row: e.row + i })));
        }
        setResults((x) => ({ ...x, [s.id]: { dry: dryRun, r: total } }));
        // Later sheets of this import may refer to what this one creates.
        const cr = d.target ? CREATES[d.target] : undefined;
        const col = cr ? d.mapping[cr.field] : undefined;
        if (cr && col)
          coming[cr.what] = [
            ...(coming[cr.what] ?? []),
            ...s.rows.map((r) => (r[col] ?? '').trim()).filter(Boolean),
          ];
        // Later sheets refer to earlier ones (invoices to customers): stop loading after a failure.
        if (!dryRun && total.summary.failed > 0) {
          setMsg(t('xl.stopped', { sheet: s.name }));
          break;
        }
      } catch (err) {
        setMsg(`${s.name}: ${(err as Error).message}`);
        break;
      }
    }
    setBusy(null);
    if (!dryRun) void qc.invalidateQueries();
  };

  const name = (cmd: string | null) => {
    const x = targets.find((y) => y.command === cmd);
    return x ? (lang === 'he' ? x.he : x.en) : '';
  };
  const have = new Set(ordered.map((x) => x.d.target));
  const checked = ordered.length > 0 && ordered.every(({ s }) => results[s.id]?.dry);
  const allValid = checked && ordered.every(({ s }) => results[s.id]?.r.summary.failed === 0);

  return (
    <section className="mb-8 flex flex-col gap-4 rounded-lg border border-line bg-panel p-4">
      <div>
        <h2 className="text-[15px] font-semibold">{t('xl.title')}</h2>
        <p className="text-[13px] text-muted">{t('xl.desc')}</p>
      </div>

      {/* 1. What to export */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="font-medium">1. {t('xl.step1')}</span>
          <select className={input} value={source} onChange={(e) => setSource(e.target.value)}>
            {(guide.data?.sources ?? []).map((s) => (
              <option key={s.key} value={s.key}>
                {lang === 'he' ? s.he : s.en}
              </option>
            ))}
          </select>
        </div>
        <ul className="flex flex-col gap-1 text-[13px]">
          {(guide.data?.steps ?? []).map((st) => (
            <li key={st.target} className="flex items-start gap-2">
              {have.has(st.target) ? (
                <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-success" />
              ) : (
                <CircleDashed size={15} className="mt-0.5 shrink-0 text-subtle" />
              )}
              <span>
                <span className="font-medium">
                  {st.name ? (lang === 'he' ? st.name.he : st.name.en) : name(st.target)}
                </span>
                {st.required ? '' : ` (${t('xl.optional')})`}:{' '}
                <span className="text-muted">{lang === 'he' ? st.he : st.en}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>

      {/* 2. Drop the files */}
      <label
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void onFiles(e.dataTransfer.files);
        }}
        className={`flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed p-6 text-[13px] ${drag ? 'border-fg bg-hover' : 'border-line'}`}
      >
        <Upload size={18} className="text-muted" />
        <span className="font-medium">2. {t('xl.step2')}</span>
        <span className="text-xs text-muted">{busy === 'read' ? '…' : t('xl.drop')}</span>
        <input
          type="file"
          multiple
          accept=".xlsx,.csv,.txt"
          className="hidden"
          onChange={(e) => e.target.files && void onFiles(e.target.files)}
        />
      </label>

      {/* 3. What ERP4 understood */}
      {sheets.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            <span className="font-medium">3. {t('xl.step3')}</span>
            <label className="flex items-center gap-1 text-muted">
              {t('xl.cutover')}
              <input
                type="date"
                className={`${input} h-7`}
                value={cutover}
                onChange={(e) => setCutover(e.target.value)}
              />
            </label>
          </div>
          <div className="overflow-x-auto rounded-md border border-line">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-xs text-muted">
                  <th className="px-3 py-2 text-start font-medium">{t('xl.sheet')}</th>
                  <th className="px-3 py-2 text-start font-medium">{t('xl.isWhat')}</th>
                  <th className="px-3 py-2 text-start font-medium">{t('xl.rows')}</th>
                  <th className="px-3 py-2 text-start font-medium">{t('xl.columns')}</th>
                  <th className="px-3 py-2 text-start font-medium">{t('xl.result')}</th>
                </tr>
              </thead>
              <tbody>
                {sheets.map((s) => {
                  const d = detected[s.id];
                  const res = results[s.id];
                  return (
                    <tr key={s.id} className="border-t border-line align-top">
                      <td className="px-3 py-2">
                        <span className="flex items-center gap-1.5">
                          <FileSpreadsheet size={14} className="text-muted" /> {s.name}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <select
                          className={`${input} h-7`}
                          value={d?.target ?? ''}
                          onChange={(e) => void setTarget(s, e.target.value)}
                        >
                          <option value="">{t('xl.skip')}</option>
                          {targets.map((x) => (
                            <option key={x.command} value={x.command}>
                              {lang === 'he' ? x.he : x.en}
                            </option>
                          ))}
                        </select>
                        {d?.target && d.confidence < 0.7 && (
                          <div className="mt-0.5 text-[11px] text-warning">{t('xl.unsure')}</div>
                        )}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{s.rows.length.toLocaleString()}</td>
                      <td className="px-3 py-2 text-xs text-muted">
                        {d?.target && (
                          <details>
                            <summary className="cursor-pointer">
                              {Object.entries(d.mapping)
                                .map(([f, h]) => `${h} → ${f}`)
                                .join(', ') || t('xl.noColumns')}
                            </summary>
                            <div className="mt-1 grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
                              {d.fields.map((f) => (
                                <label key={f} className="contents">
                                  <span
                                    dir="ltr"
                                    className={d.required.includes(f) ? 'font-medium text-fg' : ''}
                                  >
                                    {f}
                                  </span>
                                  <select
                                    className={`${input} h-6 text-xs`}
                                    value={d.mapping[f] ?? ''}
                                    onChange={(e) => setColumn(s, f, e.target.value)}
                                  >
                                    <option value="">-</option>
                                    {s.headers.map((h) => (
                                      <option key={h} value={h}>
                                        {h}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              ))}
                            </div>
                          </details>
                        )}
                        {d?.target && Object.keys(constantsFor(d)).length > 0 && (
                          <div className="mt-0.5">
                            {t('xl.fixed')}:{' '}
                            <bdi dir="ltr">
                              {Object.entries(constantsFor(d))
                                .map(([k, v]) => `${k} = ${String(v)}`)
                                .join(', ')}
                            </bdi>
                          </div>
                        )}
                        {d?.target &&
                          d.missing.filter((f) => !(f in constantsFor(d))).length > 0 && (
                            <div className="text-danger">
                              {t('xl.missing')}:{' '}
                              {d.missing.filter((f) => !(f in constantsFor(d))).join(', ')}
                            </div>
                          )}
                      </td>
                      <td className="px-3 py-2 text-xs">
                        {busy === s.id
                          ? '…'
                          : res
                            ? res.dry
                              ? t('xl.checked', {
                                  valid: res.r.summary.valid,
                                  failed: res.r.summary.failed,
                                })
                              : t('xl.loaded', {
                                  created: res.r.summary.created,
                                  replayed: res.r.summary.replayed,
                                  failed: res.r.summary.failed,
                                })
                            : ''}
                        {res && res.r.errors.length > 0 && (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-danger">
                              {t('xl.errors', { n: res.r.errors.length })}
                            </summary>
                            <ul className="mt-1 max-h-40 overflow-auto">
                              {res.r.errors.slice(0, 50).map((e, i) => (
                                <li key={i}>
                                  {t('xl.row', { n: e.row + 1 })}: {e.message}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {msg && <div className="text-[13px] text-danger">{msg}</div>}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={button}
              disabled={busy !== null || !ordered.length}
              onClick={() => void runAll(true)}
            >
              4. {t('xl.check')}
            </button>
            <button
              type="button"
              className={button}
              disabled={busy !== null || !allValid}
              title={allValid ? undefined : t('xl.checkFirst')}
              onClick={() => void runAll(false)}
            >
              5. {t('xl.load')}
            </button>
            <span className="text-xs text-muted">{t('xl.safe')}</span>
          </div>
        </div>
      )}
      {!sheets.length && msg && <div className="text-[13px] text-danger">{msg}</div>}
    </section>
  );
}

async function fetchDetect(list: Sheet[]) {
  const who = await loadIdentity();
  return call<{
    sheets: Detected[];
    targets: { command: string; he: string; en: string; order: number }[];
  }>('/v1/migration/detect', {
    method: 'POST',
    body: JSON.stringify({
      companyId: who.companyId,
      sheets: list.map((s) => ({ name: s.name, headers: s.headers })),
    }),
  });
}
