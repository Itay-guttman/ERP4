import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { MessageKey } from '@erp4/i18n';
import { FileText, ImagePlus, Printer, Trash2 } from 'lucide-react';
import { command, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { button, input, Tabs } from './ui.tsx';
import { useUiModules } from './ModulePages.tsx';
import { printDoc, useSources } from './Screen.tsx';

/**
 * Document production: every document the ERP issues in one place. Pick a type, then print one
 * document, or every document in a date range in one go (each legal document is an original the
 * first time, a copy after). The design tab sets the company's logo, colour and details, with a
 * live preview of a sample invoice.
 */

interface DocType {
  form: string;
  variant: string;
  he: string;
  en: string;
  group: string;
}
interface ProfileDto {
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  logo: string | null;
  accent: string;
  footer: string | null;
  bank_details: string | null;
}
type Row = Record<string, unknown> & { id: string };

const fmtDate = (v: unknown) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)
    ? v.slice(0, 10).split('-').reverse().join('/')
    : '';
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;
const todayIso = () => new Date().toISOString().slice(0, 10);

/** Opens HTML from an authenticated GET in a new window (the API needs our headers). */
async function openHtml(path: string): Promise<string | null> {
  const w = window.open('', '_blank');
  const who = await loadIdentity();
  const r = await fetch(path, {
    headers: { 'x-erp4-user': who.userId, 'x-erp4-companies': who.companyIds.join(',') },
  });
  if (!r.ok) {
    w?.close();
    const b = (await r.json().catch(() => ({}))) as { error?: string };
    return b.error ?? r.statusText;
  }
  const html = await r.text();
  if (w) {
    w.document.open();
    w.document.write(html);
    w.document.close();
  }
  return null;
}

export function DocumentCenter() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'docs' | 'look'>('docs');
  return (
    <div className="mx-auto max-w-7xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('nav.documents')}</h1>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['docs', t('doc.types')],
          ['look', t('doc.look')],
        ]}
      />
      {tab === 'docs' ? <DocList /> : <LookEditor />}
    </div>
  );
}

function DocList() {
  const { t, i18n } = useTranslation();
  const he = i18n.language === 'he';
  const cat = useQuery({
    queryKey: ['doc-catalog'],
    queryFn: () => read<{ documents: DocType[]; batch: string[] }>('/v1/documents'),
  });
  const [sel, setSel] = useState<DocType | null>(null);
  const docs = cat.data?.documents ?? [];
  const active = sel ?? docs[0] ?? null;
  const groups = ['sales', 'purchasing', 'finance'];
  return (
    <div className="grid grid-cols-[240px_1fr] gap-6">
      <nav className="space-y-5">
        {groups.map((g) => (
          <div key={g}>
            <div className="mb-1.5 px-2 text-[11px] font-medium uppercase tracking-wide text-subtle">
              {t(`doc.group.${g}` as MessageKey)}
            </div>
            {docs
              .filter((d) => d.group === g)
              .map((d) => {
                const on = active?.form === d.form && active.variant === d.variant;
                return (
                  <button
                    key={`${d.form}:${d.variant}`}
                    type="button"
                    onClick={() => setSel(d)}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-[13px] ${on ? 'bg-hover font-medium text-fg' : 'text-muted hover:bg-hover hover:text-fg'}`}
                  >
                    <FileText size={13} className="shrink-0" />
                    {he ? d.he : d.en}
                  </button>
                );
              })}
          </div>
        ))}
      </nav>
      {active && (
        <DocPanel
          key={`${active.form}:${active.variant}`}
          d={active}
          batch={cat.data?.batch.includes(active.form) ?? false}
        />
      )}
    </div>
  );
}

function DocPanel({ d, batch }: { d: DocType; batch: boolean }) {
  const { t, i18n } = useTranslation();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const s = sources.find((x) => x.name === d.form);
  const rows = useQuery({
    queryKey: ['entity', d.form, '', '', ''],
    queryFn: () => read<Row[]>(`/v1/f/${d.form}`),
  });
  const [q, setQ] = useState('');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayIso());
  const [err, setErr] = useState('');
  const dateField = s?.fields.find((f) => f.type === 'date')?.key;
  const list = (rows.data ?? [])
    .filter((r) => !q || JSON.stringify(r).toLowerCase().includes(q.toLowerCase()))
    .slice(0, 100);
  const label = (r: Row) => String(r[s?.display ?? 'doc_no'] ?? r['doc_no'] ?? r['code'] ?? '');
  const party = (r: Row) =>
    String(
      r['customer_name'] ??
        r['vendor_name'] ??
        (i18n.language === 'he' ? undefined : r['name_en'] || undefined) ??
        r['name_he'] ??
        r['name'] ??
        r['memo'] ??
        '',
    );
  const produce = async () => {
    setErr('');
    const who = await loadIdentity();
    const qs = new URLSearchParams({ companyId: who.companyId, from, to });
    if (d.variant) qs.set('variant', d.variant);
    qs.set('lang', i18n.language === 'he' ? 'he' : 'en');
    const e = await openHtml(`/v1/print/${d.form}?${qs.toString()}`);
    if (e) setErr(e === 'no_documents' ? t('doc.none') : e);
  };
  return (
    <div className="min-w-0 space-y-5">
      <div className="flex items-end justify-between gap-4">
        <h2 className="text-[15px] font-semibold">{i18n.language === 'he' ? d.he : d.en}</h2>
        {batch && (
          <div className="flex items-end gap-2 text-[12px]">
            <label className="grid gap-1 text-muted">
              {t('doc.from')}
              <input
                type="date"
                className={input}
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-muted">
              {t('doc.to')}
              <input
                type="date"
                className={input}
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
            <button
              type="button"
              className={`${button} flex items-center gap-1.5`}
              onClick={() => void produce()}
            >
              <Printer size={13} /> {t('doc.batch')}
            </button>
          </div>
        )}
      </div>
      {err && <div className="text-[12px] text-danger">{err}</div>}
      <div className="rounded-lg border border-line">
        <div className="flex items-center justify-between border-b border-line px-3 py-2">
          <span className="text-[12px] font-medium text-muted">{t('doc.recent')}</span>
          <input
            className={`${input} h-7 w-48`}
            placeholder={t('doc.search')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {list.length === 0 ? (
          <div className="px-3 py-8 text-center text-[13px] text-muted">{t('doc.none')}</div>
        ) : (
          <ul className="divide-y divide-line">
            {list.map((r) => (
              <li key={r.id} className="flex items-center gap-4 px-3 py-2 text-[13px]">
                <span className="w-24 font-medium tabular-nums">{label(r)}</span>
                <span className="w-24 text-muted tabular-nums">
                  {dateField ? fmtDate(r[dateField]) : ''}
                </span>
                <span className="min-w-0 flex-1 truncate">{party(r)}</span>
                <button
                  type="button"
                  onClick={() => void printDoc(d.form, r.id, d.variant)}
                  className="flex h-7 items-center gap-1 rounded-md border border-line px-2.5 hover:bg-hover"
                >
                  <Printer size={12} /> {t('doc.print')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Downsizes a logo to at most 600×240 (PNG); SVG is kept as it is. */
async function logoDataUrl(file: File): Promise<string> {
  const raw = await new Promise<string>((ok, fail) => {
    const fr = new FileReader();
    fr.onload = () => ok(String(fr.result));
    fr.onerror = () => fail(new Error('read'));
    fr.readAsDataURL(file);
  });
  if (file.type === 'image/svg+xml') return raw;
  const img = await new Promise<HTMLImageElement>((ok, fail) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = () => fail(new Error('image'));
    i.src = raw;
  });
  const k = Math.min(1, 600 / img.width, 240 / img.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * k));
  canvas.height = Math.max(1, Math.round(img.height * k));
  canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

const SWATCHES = [
  '#0f766e',
  '#15803d',
  '#1d4ed8',
  '#4338ca',
  '#7c3aed',
  '#be123c',
  '#c2410c',
  '#111827',
];

function LookEditor() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const prof = useQuery({
    queryKey: ['doc-profile'],
    queryFn: () => read<ProfileDto | null>('/v1/documents/profile'),
  });
  const [p, setP] = useState<ProfileDto | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [html, setHtml] = useState('');
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (prof.data !== undefined && p === null)
      setP(
        prof.data ?? {
          address: null,
          phone: null,
          email: null,
          website: null,
          logo: null,
          accent: '#0f766e',
          footer: null,
          bank_details: null,
        },
      );
  }, [prof.data, p]);
  const loadPreview = async () => {
    const who = await loadIdentity();
    const lang = i18n.language === 'he' ? 'he' : 'en';
    const r = await fetch(`/v1/documents/sample?companyId=${who.companyId}&lang=${lang}`, {
      headers: { 'x-erp4-user': who.userId, 'x-erp4-companies': who.companyIds.join(',') },
    });
    if (r.ok) setHtml(await r.text());
  };
  useEffect(() => {
    void loadPreview();
  }, [i18n.language]);
  // The preview hides the print bar and shows the page at a scale that fits.
  const srcDoc = useMemo(
    () =>
      html.replace(
        '</style>',
        '.bar{display:none}body{background:transparent}.sheet{margin:0 auto;transform-origin:top center}</style>',
      ),
    [html],
  );
  if (!p) return null;
  const set = (k: keyof ProfileDto, v: string | null) => setP({ ...p, [k]: v });
  const save = async () => {
    setBusy(true);
    setMsg('');
    try {
      await command('doc.saveProfile', {
        address: p.address ?? '',
        phone: p.phone ?? '',
        email: p.email ?? '',
        website: p.website ?? '',
        logo: p.logo,
        accent: p.accent,
        footer: p.footer ?? '',
        bankDetails: p.bank_details ?? '',
      });
      setMsg(t('doc.saved'));
      await qc.invalidateQueries({ queryKey: ['doc-profile'] });
      await loadPreview();
    } catch (e) {
      const m = (e as Error).message;
      setMsg(/owner|forbidden/i.test(m) ? t('doc.ownerOnly') : m);
    } finally {
      setBusy(false);
    }
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 2_000_000 || (f.type === 'image/svg+xml' && f.size > 500_000)) {
      setMsg(t('doc.logoTooBig'));
      return;
    }
    const url = await logoDataUrl(f);
    if (url.length > 700_000) {
      setMsg(t('doc.logoTooBig'));
      return;
    }
    set('logo', url);
  };
  const field = (
    k: keyof ProfileDto,
    label: MessageKey,
    opts: { dir?: 'ltr'; area?: boolean } = {},
  ) => (
    <label className="grid gap-1 text-[12px] text-muted">
      {t(label)}
      {opts.area ? (
        <textarea
          className={`${input} h-16 py-1.5`}
          value={p[k] ?? ''}
          onChange={(e) => set(k, e.target.value)}
        />
      ) : (
        <input
          dir={opts.dir}
          className={input}
          value={p[k] ?? ''}
          onChange={(e) => set(k, e.target.value)}
        />
      )}
    </label>
  );
  return (
    <div className="grid grid-cols-[360px_1fr] gap-8">
      <div className="space-y-4">
        <div className="grid gap-2">
          <span className="text-[12px] text-muted">{t('doc.logo')}</span>
          <div className="flex items-center gap-3">
            <div className="flex h-16 w-40 items-center justify-center rounded-md border border-dashed border-line bg-panel">
              {p.logo ? (
                <img src={p.logo} alt="" className="max-h-14 max-w-36 object-contain" />
              ) : (
                <ImagePlus size={18} className="text-subtle" />
              )}
            </div>
            <div className="grid gap-1.5">
              <button
                type="button"
                className="h-7 rounded-md border border-line px-2.5 text-[12px] hover:bg-hover"
                onClick={() => file.current?.click()}
              >
                {t('doc.uploadLogo')}
              </button>
              {p.logo && (
                <button
                  type="button"
                  className="flex h-7 items-center gap-1 rounded-md px-2.5 text-[12px] text-muted hover:bg-hover"
                  onClick={() => set('logo', null)}
                >
                  <Trash2 size={12} /> {t('doc.removeLogo')}
                </button>
              )}
            </div>
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/svg+xml"
              className="hidden"
              onChange={(e) => void pick(e.target.files?.[0])}
            />
          </div>
          <span className="text-[11px] text-subtle">{t('doc.logoHint')}</span>
        </div>
        <div className="grid gap-1.5">
          <span className="text-[12px] text-muted">{t('doc.accent')}</span>
          <div className="flex flex-wrap items-center gap-2">
            {SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={c}
                onClick={() => set('accent', c)}
                className={`h-6 w-6 rounded-full ring-offset-2 ring-offset-ink ${p.accent === c ? 'ring-2 ring-fg' : ''}`}
                style={{ background: c }}
              />
            ))}
            <input
              type="color"
              value={p.accent}
              onChange={(e) => set('accent', e.target.value)}
              className="h-6 w-8 cursor-pointer rounded border border-line bg-transparent"
            />
          </div>
        </div>
        {field('address', 'doc.address')}
        <div className="grid grid-cols-2 gap-3">
          {field('phone', 'doc.phone', { dir: 'ltr' })}
          {field('email', 'doc.email', { dir: 'ltr' })}
        </div>
        {field('website', 'doc.website', { dir: 'ltr' })}
        {field('bank_details', 'doc.bank')}
        {field('footer', 'doc.footer', { area: true })}
        <div className="flex items-center gap-3">
          <button type="button" className={button} disabled={busy} onClick={() => void save()}>
            {t('doc.save')}
          </button>
          {msg && <span className="text-[12px] text-muted">{msg}</span>}
        </div>
      </div>
      <div className="min-w-0">
        <div className="mb-2 text-[12px] text-muted">{t('doc.preview')}</div>
        <div className="overflow-hidden rounded-lg border border-line bg-panel">
          <iframe
            title={t('doc.preview')}
            srcDoc={srcDoc}
            sandbox=""
            className="h-[1000px] w-full origin-top"
            style={{ zoom: 0.72 }}
          />
        </div>
      </div>
    </div>
  );
}
