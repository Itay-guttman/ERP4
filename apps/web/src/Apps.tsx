import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  BadgeCheck,
  Blocks,
  Check,
  Columns3,
  Copy,
  Eye,
  Code2,
  KeyRound,
  Menu,
  PenLine,
  X,
} from 'lucide-react';
import { command, read } from './finance.ts';
import { CATALOG, type CatalogApp } from './app-catalog.ts';
import { ENGINI_SITE } from './Integrations.tsx';

/**
 * Apps: self-hosted services built on ERP4's API (a WMS, field service, a shop floor), each in
 * its own repository, signed in with OAuth. Installing one adds its menu entries and the
 * columns it needs (owners only); ERP4 never runs an app's code.
 */

type L = { he: string; en: string };
export interface AppManifest {
  manifestVersion: 1;
  key: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  homepage?: string;
  url: string;
  access: 'read' | 'write';
  menu: { label: L; path: string }[];
  fields: {
    entity: string;
    type: string;
    label: L;
    options?: { value: string; label: L; color?: string }[];
  }[];
}
export interface InstalledApp {
  key: string;
  manifest: AppManifest;
  fields: { entity: string; key: string; label: L }[];
  installed_at: string;
}

/** The company's installed apps (also feeds the menu). */
export function useInstalledApps() {
  return useQuery({
    queryKey: ['apps'],
    queryFn: () => read<InstalledApp[]>('/v1/apps'),
    staleTime: 60_000,
  });
}

/** Where a menu entry opens: the app's own address plus the entry's path. */
export function appLink(m: AppManifest, path: string): string {
  return `${m.url.replace(/\/+$/, '')}${path}`;
}

const SCREEN: Record<string, L> = {
  'inv.item': { he: 'פריטים', en: 'Items' },
  'sales.so': { he: 'הזמנות לקוח', en: 'Sales orders' },
  'purch.po': { he: 'הזמנות רכש', en: 'Purchase orders' },
  'ar.customer': { he: 'לקוחות', en: 'Customers' },
  'ap.vendor': { he: 'ספקים', en: 'Vendors' },
  'inv.warehouse': { he: 'מחסנים', en: 'Warehouses' },
};

/** The shape the review screen shows (ERP4 checks the whole manifest when installing). */
function looksLikeManifest(m: unknown): m is AppManifest {
  const str = (v: unknown) => typeof v === 'string';
  const label = (v: unknown) =>
    !!v && typeof v === 'object' && str((v as L).he) && str((v as L).en);
  const x = m as Partial<AppManifest> | null;
  return (
    !!x &&
    x.manifestVersion === 1 &&
    str(x.key) &&
    str(x.name) &&
    str(x.version) &&
    str(x.url) &&
    (x.access === 'read' || x.access === 'write') &&
    (x.description === undefined || str(x.description)) &&
    (x.menu === undefined ||
      (Array.isArray(x.menu) && x.menu.every((i) => label(i?.label) && str(i?.path)))) &&
    (x.fields === undefined ||
      (Array.isArray(x.fields) &&
        x.fields.every((f) => label(f?.label) && str(f?.entity) && str(f?.type))))
  );
}

const card = 'rounded-xl border border-line bg-panel';
const btn =
  'inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-colors';
const primary = `${btn} bg-brand text-white hover:opacity-90 disabled:opacity-50`;
const secondary = `${btn} border border-line hover:bg-hover`;

function AppIcon({ name }: { name: string }) {
  return (
    <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-line bg-secondary text-[15px] font-semibold">
      {name
        .replace(/^ERP4\s+/i, '')
        .slice(0, 1)
        .toUpperCase()}
    </div>
  );
}

export function AppsPage() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language === 'he' ? 'he' : 'en';
  const qc = useQueryClient();
  const installed = useInstalledApps();
  const [review, setReview] = useState<AppManifest | null>(null);
  const blurb = review
    ? CATALOG.find((c) => c.manifest.key === review.key)?.blurb[lang]
    : undefined;
  const [paste, setPaste] = useState('');
  const [pasteErr, setPasteErr] = useState('');
  const [copied, setCopied] = useState(false);
  const has = (key: string) => installed.data?.find((a) => a.key === key);

  const uninstall = async (a: InstalledApp) => {
    if (!window.confirm(t('apps.uninstallConfirm', { name: a.manifest.name }))) return;
    try {
      await command('apps.uninstall', { key: a.key });
    } catch (e) {
      window.alert((e as Error).message);
    }
    await qc.invalidateQueries({ queryKey: ['apps'] });
    await qc.invalidateQueries({ queryKey: ['ui-fields'] });
  };
  const fromPaste = () => {
    setPasteErr('');
    try {
      const m = JSON.parse(paste) as AppManifest;
      if (!looksLikeManifest(m)) throw new Error();
      setReview({ ...m, menu: m.menu ?? [], fields: m.fields ?? [] });
    } catch {
      setPasteErr(t('apps.invalid'));
    }
  };
  const create = 'npm create erp4-app@latest my-app';

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 pb-16">
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[12px] font-medium text-subtle">
          <Blocks size={14} /> {t('apps.kicker')}
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{t('apps.title')}</h1>
        <p className="max-w-2xl text-[14px] leading-relaxed text-muted">{t('apps.lead')}</p>
      </header>

      <section className="flex flex-col gap-3">
        <h2 className="text-[13px] font-medium text-muted">{t('apps.installed')}</h2>
        {installed.data?.length ? (
          <div className="grid gap-3 md:grid-cols-2">
            {installed.data.map((a) => (
              <div key={a.key} className={`${card} flex flex-col gap-3 p-4`}>
                <div className="flex items-start gap-3">
                  <AppIcon name={a.manifest.name} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{a.manifest.name}</span>
                      <span className="text-[11px] text-subtle tabular-nums">
                        v{a.manifest.version}
                      </span>
                    </div>
                    <div className="truncate text-[12px] text-subtle" dir="ltr">
                      {a.manifest.url}
                    </div>
                  </div>
                  <AccessBadge access={a.manifest.access} />
                </div>
                <div className="flex flex-wrap gap-2">
                  {a.manifest.menu.map((m) => (
                    <a
                      key={m.path}
                      href={appLink(a.manifest, m.path)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={secondary}
                    >
                      {m.label[lang]} <ArrowUpRight size={13} />
                    </a>
                  ))}
                  <span className="flex-1" />
                  <button
                    type="button"
                    className={`${btn} text-muted hover:bg-hover hover:text-danger`}
                    onClick={() => void uninstall(a)}
                  >
                    {t('apps.uninstall')}
                  </button>
                </div>
                {a.fields.length > 0 && (
                  <div className="text-[12px] text-subtle">
                    {t('apps.addedColumns')}:{' '}
                    {a.fields
                      .map((f) => `${f.label[lang]} (${SCREEN[f.entity]?.[lang] ?? f.entity})`)
                      .join(' · ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className={`${card} border-dashed p-6 text-center text-[13px] text-muted`}>
            {installed.isLoading ? '…' : t('apps.none')}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-[13px] font-medium text-muted">{t('apps.catalog')}</h2>
        <div className="grid gap-3 md:grid-cols-2">
          {CATALOG.map((c) => (
            <CatalogCard
              key={c.manifest.key}
              app={c}
              lang={lang}
              installed={Boolean(has(c.manifest.key))}
              onInstall={() =>
                setReview({ ...c.manifest, url: has(c.manifest.key)?.manifest.url ?? '' })
              }
            />
          ))}
          <a
            href="https://github.com/Itay-guttman/ERP4/blob/main/docs/apps.md"
            target="_blank"
            rel="noopener noreferrer"
            className={`${card} flex flex-col justify-center gap-1 border-dashed p-4 text-[13px] text-muted hover:bg-hover`}
          >
            <span className="font-medium text-fg">{t('apps.listYours')}</span>
            {t('apps.listYoursLead')}
          </a>
        </div>
      </section>

      <section className="grid gap-3 md:grid-cols-2">
        <div className={`${card} flex flex-col gap-3 p-4`}>
          <div className="font-medium">{t('apps.build')}</div>
          <p className="text-[13px] leading-relaxed text-muted">{t('apps.buildLead')}</p>
          <div
            className="flex items-center gap-2 rounded-lg border border-line bg-bg px-3 py-2 font-mono text-[12px]"
            dir="ltr"
          >
            <span className="text-subtle">$</span>
            <span className="flex-1 truncate">{create}</span>
            <button
              type="button"
              aria-label={t('apps.copy')}
              className="text-muted hover:text-fg"
              onClick={() => {
                void navigator.clipboard?.writeText(create);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <ul className="flex flex-col gap-1.5 text-[12px] text-muted">
            <li className="flex gap-2">
              <KeyRound size={13} className="mt-0.5 shrink-0" /> {t('apps.point.oauth')}
            </li>
            <li className="flex gap-2">
              <PenLine size={13} className="mt-0.5 shrink-0" /> {t('apps.point.sdk')}
            </li>
            <li className="flex gap-2">
              <Menu size={13} className="mt-0.5 shrink-0" /> {t('apps.point.manifest')}
            </li>
          </ul>
          <p className="text-[12px] text-subtle">
            {t('apps.engini')}{' '}
            <a
              href={ENGINI_SITE}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-fg"
            >
              Engini
            </a>
            .
          </p>
        </div>
        <div className={`${card} flex flex-col gap-3 p-4`}>
          <div className="font-medium">{t('apps.fromManifest')}</div>
          <p className="text-[13px] text-muted">{t('apps.fromManifestLead')}</p>
          <textarea
            dir="ltr"
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder='{ "manifestVersion": 1, "key": "my-app", … }'
            className="h-32 resize-none rounded-lg border border-line bg-bg p-2 font-mono text-[12px] outline-none focus:border-fg/40"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={secondary}
              disabled={!paste.trim()}
              onClick={fromPaste}
            >
              <Eye size={14} /> {t('apps.review')}
            </button>
            {pasteErr && <span className="text-[12px] text-danger">{pasteErr}</span>}
          </div>
        </div>
      </section>

      {review && (
        <ReviewInstall
          manifest={review}
          blurb={blurb}
          lang={lang}
          update={Boolean(has(review.key))}
          onClose={() => setReview(null)}
          onDone={async () => {
            setReview(null);
            setPaste('');
            await qc.invalidateQueries({ queryKey: ['apps'] });
            await qc.invalidateQueries({ queryKey: ['ui-fields'] });
          }}
        />
      )}
    </div>
  );
}

function AccessBadge({ access }: { access: 'read' | 'write' }) {
  const { t } = useTranslation();
  return (
    <span
      className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] ${access === 'write' ? 'border-amber-500/40 text-amber-600 dark:text-amber-400' : 'border-line text-muted'}`}
    >
      {t(access === 'write' ? 'apps.access.write' : 'apps.access.read')}
    </span>
  );
}

function CatalogCard({
  app,
  lang,
  installed,
  onInstall,
}: {
  app: CatalogApp;
  lang: 'he' | 'en';
  installed: boolean;
  onInstall: () => void;
}) {
  const { t } = useTranslation();
  const m = app.manifest;
  return (
    <div className={`${card} flex flex-col gap-3 p-4`}>
      <div className="flex items-start gap-3">
        <AppIcon name={m.name} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="font-medium">{m.name}</span>
            {app.official && (
              <BadgeCheck size={14} className="text-brand" aria-label={t('apps.official')} />
            )}
          </div>
          <div className="text-[12px] text-subtle">
            {app.category[lang]} · {app.by}
          </div>
        </div>
        <AccessBadge access={m.access} />
      </div>
      <p className="text-[13px] leading-relaxed text-muted">{app.blurb[lang]}</p>
      <div className="mt-auto flex items-center gap-2">
        <button type="button" className={installed ? secondary : primary} onClick={onInstall}>
          {t(installed ? 'apps.update' : 'apps.install')}
        </button>
        <a href={app.repo} target="_blank" rel="noopener noreferrer" className={secondary}>
          <Code2 size={14} /> {t('apps.source')}
        </a>
      </div>
    </div>
  );
}

/** What installing does, before it happens: access, menu, columns, and where the app runs. */
function ReviewInstall({
  manifest,
  blurb,
  lang,
  update,
  onClose,
  onDone,
}: {
  manifest: AppManifest;
  /** The catalog's description in the reader's language, when the app is listed. */
  blurb?: string | undefined;
  lang: 'he' | 'en';
  update: boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [url, setUrl] = useState(manifest.url);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const install = async () => {
    setBusy(true);
    setErr('');
    try {
      await command('apps.install', { manifest: { ...manifest, url: url.trim() } });
      await onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={manifest.name}
        className="flex max-h-[85vh] w-full max-w-lg flex-col gap-4 overflow-auto rounded-2xl border border-line bg-panel p-5 shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <AppIcon name={manifest.name} />
          <div className="min-w-0 flex-1">
            <div className="font-semibold">
              {t(update ? 'apps.updateTitle' : 'apps.installTitle', { name: manifest.name })}
            </div>
            <div className="text-[12px] text-subtle">
              v{manifest.version}
              {manifest.author ? ` · ${manifest.author}` : ''}
            </div>
          </div>
          <button
            type="button"
            aria-label={t('grid.cancel')}
            onClick={onClose}
            className="text-muted hover:text-fg"
          >
            <X size={16} />
          </button>
        </div>
        {(blurb ?? manifest.description) && (
          <p className="text-[13px] leading-relaxed text-muted">{blurb ?? manifest.description}</p>
        )}
        <label className="flex flex-col gap-1 text-[13px]">
          <span className="font-medium">{t('apps.runsAt')}</span>
          <input
            dir="ltr"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://wms.example.com"
            className="h-9 rounded-md border border-line bg-bg px-2 outline-none focus:border-fg/40"
          />
          <span className="text-[12px] text-subtle">{t('apps.runsAtHint')}</span>
        </label>
        <div className="flex flex-col gap-2 rounded-lg border border-line p-3 text-[13px]">
          <Row icon={KeyRound} title={t('apps.asks')}>
            {t(manifest.access === 'write' ? 'apps.asksWrite' : 'apps.asksRead')}
          </Row>
          <Row icon={Menu} title={t('apps.menu')}>
            {manifest.menu.length ? manifest.menu.map((m) => m.label[lang]).join(' · ') : '—'}
          </Row>
          <Row icon={Columns3} title={t('apps.columns')}>
            {manifest.fields.length
              ? manifest.fields
                  .map((f) => `${f.label[lang]} → ${SCREEN[f.entity]?.[lang] ?? f.entity}`)
                  .join(' · ')
              : '—'}
          </Row>
        </div>
        <p className="text-[12px] text-subtle">{t('apps.trust')}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={primary}
            disabled={busy || !url.trim()}
            onClick={() => void install()}
          >
            {t(update ? 'apps.update' : 'apps.install')}
          </button>
          <button type="button" className={secondary} onClick={onClose}>
            {t('grid.cancel')}
          </button>
        </div>
        {err && <div className="text-[12px] text-danger">{err}</div>}
      </div>
    </div>,
    document.body,
  );
}

function Row({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof Menu;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-2">
      <Icon size={14} className="mt-0.5 shrink-0 text-muted" />
      <div>
        <div className="font-medium">{title}</div>
        <div className="text-muted">{children}</div>
      </div>
    </div>
  );
}
