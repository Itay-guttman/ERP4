import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { command, read } from './finance.ts';
import { useTranslation } from 'react-i18next';
import {
  EyeOff,
  LayoutDashboard,
  FileSignature,
  FileText,
  ArrowRightLeft,
  BarChart3,
  Bot,
  Boxes,
  Briefcase,
  Building2,
  Factory,
  Handshake,
  Home as HomeIcon,
  Languages,
  PanelLeftClose,
  PanelLeftOpen,
  Moon,
  LogOut,
  Network,
  Plug,
  ArrowUpRight,
  Blocks,
  BadgeCheck,
  ClipboardList,
  CreditCard,
  FileInput,
  Receipt,
  Settings,
  Ship,
  ShoppingCart,
  Sun,
  Table2,
  Users,
  Wallet,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { MessageKey } from '@erp4/i18n';
import { applyLocale } from './i18n.ts';
import { useTheme } from './theme.ts';
import { Home } from './Home.tsx';
import { Tables } from './Tables.tsx';
import { FinancePage, PurchasingPage, SalesPage } from './FinancePages.tsx';
import { InventoryPage } from './OperationsPages.tsx';
import { ModulePage } from './ModulePages.tsx';
import { AiWorkersPage, ReportsPage, SettingsPage, type SettingsTab } from './PlatformPages.tsx';
import { KeyHelp, Palette, type PaletteItem } from './Palette.tsx';
import { MigrationPage } from './MigrationPage.tsx';
import { DocsPage } from './Documents.tsx';
import { DashboardsPage } from './Dashboards.tsx';
import { DocumentCenter } from './DocumentCenter.tsx';
import { DataMap } from './DataMap.tsx';
import { logout } from './Login.tsx';
import { CrystalBall } from './Assistant.tsx';
import { TasksProjectsPage } from './Boards.tsx';
import { IntegrationsPage } from './Integrations.tsx';
import { AppsPage, appLink, useInstalledApps } from './Apps.tsx';
import { CompanySwitcher } from './CompanySwitcher.tsx';
import { NotificationBell } from './NotificationBell.tsx';
import { useGlobalShortcuts } from './shortcuts.ts';
import { Mark, Wordmark } from './Logo.tsx';
import { useEdition } from './edition.ts';

/** Built-in pages, or `mod:<key>` for a module page generated from the server's description. */
type Page =
  | 'home'
  | 'tables'
  | 'finance'
  | 'sales'
  | 'purchasing'
  | 'inventory'
  | 'connections'
  | 'apps'
  | 'reports'
  | 'ai'
  | 'settings'
  | 'migrate'
  | 'contracts'
  | 'dashboards'
  | 'documents'
  | 'datamap'
  | `mod:${string}`;

interface NavItem {
  key: MessageKey;
  icon: LucideIcon;
  page: Page;
}

/** ERP modules (spec 5.4). Every module has a working page, API and MCP tools. */
const ERP_MODULES: NavItem[] = [
  { key: 'nav.finance', icon: Wallet, page: 'finance' },
  { key: 'nav.purchasing', icon: ShoppingCart, page: 'purchasing' },
  { key: 'nav.procure', icon: ClipboardList, page: 'mod:proc' },
  { key: 'nav.apinv', icon: FileInput, page: 'mod:apinv' },
  { key: 'nav.expenses', icon: CreditCard, page: 'mod:exp' },
  { key: 'nav.approvals', icon: BadgeCheck, page: 'mod:spend' },
  { key: 'nav.import', icon: Ship, page: 'mod:imp' },
  { key: 'nav.inventory', icon: Boxes, page: 'inventory' },
  { key: 'nav.sales', icon: Receipt, page: 'sales' },
  { key: 'nav.assembly', icon: Wrench, page: 'inventory' },
  { key: 'nav.manufacturing', icon: Factory, page: 'mod:mfg' },
  { key: 'nav.contracts', icon: FileSignature, page: 'contracts' },
  { key: 'nav.crm', icon: Handshake, page: 'mod:crm' },
  { key: 'nav.hr', icon: Users, page: 'mod:hr' },
  { key: 'nav.projects', icon: Briefcase, page: 'mod:proj' },
  { key: 'nav.assets', icon: Building2, page: 'mod:fa' },
  { key: 'nav.dashboards', icon: LayoutDashboard, page: 'dashboards' },
  { key: 'nav.reports', icon: BarChart3, page: 'reports' },
  { key: 'nav.documents', icon: FileText, page: 'documents' },
];

const BUILD_ITEMS: NavItem[] = [
  { key: 'nav.tables', icon: Table2, page: 'tables' },
  { key: 'nav.datamap', icon: Network, page: 'datamap' },
  { key: 'nav.aiWorkers', icon: Bot, page: 'ai' },
  { key: 'nav.connections', icon: Plug, page: 'connections' },
  { key: 'nav.apps', icon: Blocks, page: 'apps' },
  { key: 'nav.migrate', icon: ArrowRightLeft, page: 'migrate' },
];

const ALL_ITEMS: NavItem[] = [
  { key: 'nav.home', icon: HomeIcon, page: 'home' },
  ...ERP_MODULES,
  ...BUILD_ITEMS,
];

export function App() {
  const { t, i18n } = useTranslation();
  // An edition (Payables, Procure, Expenses) shows only its own screens.
  const edition = useEdition();
  const allowed = (n: NavItem) => !edition.pages || edition.pages.includes(n.page);
  const ALL = edition.pages
    ? ALL_ITEMS.filter((n) => n.page !== 'home' && allowed(n)).sort(
        (a, b) => (edition.pages ?? []).indexOf(a.page) - (edition.pages ?? []).indexOf(b.page),
      )
    : ALL_ITEMS;
  const editionModules = ERP_MODULES.filter(allowed);
  const editionBuild = BUILD_ITEMS.filter(allowed);
  useEffect(() => {
    document.title = edition.name;
  }, [edition.name]);
  const [page, setPage] = useState<Page>('home');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [active, setActive] = useState<MessageKey>('nav.home');
  // An edition opens on its own product screen.
  useEffect(() => {
    const first = edition.pages ? ALL[0] : undefined;
    if (first && page === 'home') {
      setPage(first.page);
      setActive(first.key);
    }
  }, [edition.key]);
  const [openTable, setOpenTable] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const installedApps = useInstalledApps();
  const qc = useQueryClient();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('erp4.sidebar') === 'collapsed';
    } catch {
      return false;
    }
  });
  const toggleSidebar = () =>
    setCollapsed((v) => {
      try {
        localStorage.setItem('erp4.sidebar', v ? 'open' : 'collapsed');
      } catch {
        // private mode
      }
      return !v;
    });
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);

  const go = (item: NavItem) => {
    setSettingsTab('general');
    setPage(item.page);
    setActive(item.key);
  };

  /** Modules a company hides from the menu (Settings brings them back). */
  const views = useQuery({
    queryKey: ['ui-views'],
    queryFn: () => read<{ view: string; hidden?: string[] }[]>('/v1/ui/views'),
  });
  const menuHidden = views.data?.find((v) => v.view === 'menu')?.hidden ?? [];
  const hideModule = (key: string) =>
    void command('ui.setHidden', { view: 'menu', hidden: [...menuHidden, key] }).then(() =>
      qc.invalidateQueries({ queryKey: ['ui-views'] }),
    );
  const NavButton = ({ item }: { item: NavItem }) => {
    const isActive = item.key === active;
    const Icon = item.icon;
    return (
      <div className="group relative">
        <button
          type="button"
          onClick={() => go(item)}
          title={collapsed ? t(item.key) : undefined}
          className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start text-[13px] transition-colors ${collapsed ? 'justify-center' : ''} ${
            isActive
              ? 'bg-secondary font-medium text-fg'
              : 'text-muted hover:bg-hover hover:text-fg'
          }`}
        >
          <Icon size={15} strokeWidth={1.75} className="shrink-0" />
          {!collapsed && <span className="flex-1 truncate">{t(item.key)}</span>}
        </button>
        {!collapsed && item.page !== 'home' && item.page !== 'settings' && (
          <button
            type="button"
            title={t('nav.hide')}
            aria-label={t('nav.hide')}
            onClick={() => hideModule(item.key)}
            className="absolute end-1.5 top-1/2 hidden -translate-y-1/2 rounded p-0.5 text-subtle hover:text-fg group-hover:block"
          >
            <EyeOff size={13} />
          </button>
        )}
      </div>
    );
  };

  const Section = ({ title, items }: { title: MessageKey; items: NavItem[] }) => (
    <div className="flex flex-col gap-0.5">
      {!collapsed && (
        <div className="px-2.5 pb-1 text-[11px] font-medium text-subtle">{t(title)}</div>
      )}
      {items.map((m) => (
        <NavButton key={m.key} item={m} />
      ))}
    </div>
  );

  const ThemeIcon = theme === 'dark' ? Sun : Moon;
  const SETTINGS: NavItem = { key: 'nav.settings', icon: Settings, page: 'settings' };
  const current = [...ALL, SETTINGS].find((n) => n.key === active);

  const NAV_ORDER = [...ALL, SETTINGS];
  const paletteItems: PaletteItem[] = NAV_ORDER.map((n) => ({
    id: n.key,
    label: t(n.key),
    hint: t('pal.screen'),
    run: () => go(n),
  }));
  const shortcuts = useMemo(
    () => ({
      openPalette: () => setPalette(true),
      openHelp: () => setHelp(true),
      refresh: () => void qc.invalidateQueries(),
      moveScreen: (delta: 1 | -1) => {
        const i = NAV_ORDER.findIndex((n) => n.key === active);
        const next = NAV_ORDER[(i + delta + NAV_ORDER.length) % NAV_ORDER.length];
        if (next) go(next);
      },
      isRtl: () => document.documentElement.dir === 'rtl',
    }),
    [active, qc],
  );
  useGlobalShortcuts(shortcuts);

  return (
    <div className="flex h-full bg-ink text-fg">
      {palette && <Palette items={paletteItems} onClose={() => setPalette(false)} />}
      {help && <KeyHelp onClose={() => setHelp(false)} />}
      <aside
        className={`flex shrink-0 flex-col gap-5 border-e border-line px-2.5 py-3 transition-[width] ${collapsed ? 'w-14' : 'w-56'}`}
      >
        <div
          className={`flex h-7 items-center ${collapsed ? 'justify-center' : 'justify-between px-2'}`}
        >
          <button type="button" onClick={() => go(ALL[0] as NavItem)} aria-label={t('nav.home')}>
            {edition.pages ? (
              <span className="text-[14px] font-semibold tracking-tight">
                {collapsed ? edition.name.slice(0, 1) : edition.name}
              </span>
            ) : collapsed ? (
              <Mark className="h-6 w-6" />
            ) : (
              <Wordmark className="h-[18px] w-[58px]" />
            )}
          </button>
          {!collapsed && (
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label={t('nav.collapse')}
              className="rounded-md p-1 text-subtle hover:bg-hover hover:text-fg"
            >
              <PanelLeftClose size={15} strokeWidth={1.75} className="rtl:-scale-x-100" />
            </button>
          )}
        </div>
        <CompanySwitcher collapsed={collapsed} />
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
          {!edition.pages && <NavButton item={ALL[0] as NavItem} />}
          <Section
            title="nav.section.erp"
            items={editionModules.filter((m) => !menuHidden.includes(m.key))}
          />
          <Section
            title="nav.section.build"
            items={editionBuild.filter((m) => !menuHidden.includes(m.key))}
          />
          {(installedApps.data ?? []).some((a) => a.manifest.menu.length) && (
            <div className="flex flex-col gap-0.5">
              {!collapsed && (
                <div className="px-2.5 pb-1 text-[11px] font-medium text-subtle">
                  {t('nav.section.apps')}
                </div>
              )}
              {(installedApps.data ?? []).flatMap((a) =>
                a.manifest.menu.map((m) => {
                  const label = m.label[i18n.language === 'he' ? 'he' : 'en'];
                  return (
                    <a
                      key={`${a.key}${m.path}`}
                      href={appLink(a.manifest, m.path)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={collapsed ? label : a.manifest.name}
                      className={`group flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg ${collapsed ? 'justify-center' : ''}`}
                    >
                      <Blocks size={15} strokeWidth={1.75} className="shrink-0" />
                      {!collapsed && (
                        <>
                          <span className="flex-1 truncate">{label}</span>
                          <ArrowUpRight
                            size={12}
                            className="text-subtle opacity-0 group-hover:opacity-100 rtl:-scale-x-100"
                          />
                        </>
                      )}
                    </a>
                  );
                }),
              )}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-0.5 border-t border-line pt-2">
          <NavButton item={SETTINGS} />
          {[
            {
              icon: ThemeIcon,
              label: t(theme === 'dark' ? 'theme.light' : 'theme.dark'),
              run: toggleTheme,
            },
            {
              icon: Languages,
              label: t('lang.toggle'),
              run: () => applyLocale(i18n.language === 'he' ? 'en' : 'he'),
            },
            ...(collapsed
              ? [{ icon: PanelLeftOpen, label: t('nav.expand'), run: toggleSidebar }]
              : []),
            { icon: LogOut, label: t('auth.logout'), run: () => void logout() },
            {
              icon: LogOut,
              label: t('auth.logoutAll'),
              run: () => {
                if (window.confirm(t('auth.logoutAllConfirm'))) void logout(true);
              },
            },
          ].map(({ icon: Icon, label, run }) => (
            <button
              key={label}
              type="button"
              onClick={run}
              title={collapsed ? label : undefined}
              className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start text-[13px] text-muted hover:bg-hover hover:text-fg ${collapsed ? 'justify-center' : ''}`}
            >
              <Icon size={15} strokeWidth={1.75} className="rtl:-scale-x-100" />
              {!collapsed && <span>{label}</span>}
            </button>
          ))}
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-5 text-[13px]">
          <span className="text-muted">{edition.name}</span>
          <span className="text-subtle">/</span>
          <span className="font-medium">{current ? t(current.key) : ''}</span>
          <span className="ms-auto" />
          <NotificationBell />
        </header>
        <main className={`min-w-0 flex-1 overflow-auto ${page === 'home' ? '' : 'dot-grid-soft'}`}>
          {page === 'home' && (
            <Home
              onMigrate={() => {
                setPage('migrate');
                setActive('nav.migrate');
              }}
              onBuildTable={() => {
                setPage('tables');
                setActive('nav.tables');
                setOpenTable(true);
              }}
              onOpen={(p) => {
                setPage(p);
                setActive(
                  p === 'sales'
                    ? 'nav.sales'
                    : p === 'purchasing'
                      ? 'nav.purchasing'
                      : p === 'inventory'
                        ? 'nav.inventory'
                        : 'nav.finance',
                );
              }}
              onSettings={() => {
                setSettingsTab('ai');
                setPage('settings');
                setActive('nav.settings');
              }}
            />
          )}
          {page === 'finance' && (
            <DocsPage area="finance" title={t('nav.finance')} more={<FinancePage />} first />
          )}
          {page === 'sales' && (
            <DocsPage area="sales" title={t('nav.sales')} more={<SalesPage />} />
          )}
          {page === 'purchasing' && (
            <DocsPage area="purchasing" title={t('nav.purchasing')} more={<PurchasingPage />} />
          )}
          {page === 'inventory' && (
            <DocsPage area="inventory" title={t('nav.inventory')} more={<InventoryPage />} />
          )}
          {page === 'connections' && <IntegrationsPage />}
          {page === 'apps' && <AppsPage />}
          {page === 'reports' && <ReportsPage />}
          {page === 'ai' && <AiWorkersPage />}
          {page === 'settings' && <SettingsPage key={settingsTab} initialTab={settingsTab} />}
          {page === 'migrate' && <MigrationPage />}
          {page === 'dashboards' && <DashboardsPage />}
          {page === 'documents' && <DocumentCenter />}
          {page === 'datamap' && <DataMap />}
          {page !== 'home' && (
            <CrystalBall
              onSettings={() => {
                setSettingsTab('ai');
                setActive('nav.settings');
              }}
            />
          )}
          {page === 'contracts' && (
            <DocsPage area="contracts" title={t('nav.contracts')} more={null} />
          )}
          {page === 'mod:proj' && <TasksProjectsPage />}
          {page.startsWith('mod:') && page !== 'mod:proj' && (
            <ModulePage key={page} moduleKey={page.slice(4)} />
          )}
          {page === 'tables' && (
            <Tables openNewTable={openTable} onNewTableClosed={() => setOpenTable(false)} />
          )}
        </main>
      </div>
    </div>
  );
}
