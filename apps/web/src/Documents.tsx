import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Tabs } from './ui.tsx';
import { loc, useUiModules } from './ModulePages.tsx';
import { Screen, useSources } from './Screen.tsx';

/**
 * Sales, purchasing and inventory as Priority-style screens: one tab per top-level form
 * (customers, orders, deliveries, invoices...), each opening its sub-forms below. The older
 * task pages (receipts, payment runs, three-way match, stock moves) stay one tab away.
 */
const AREAS: Record<string, string[]> = {
  sales: ['ar.customer', 'sales.so', 'sales.delivery', 'ar.invoice', 'ar.receipt'],
  purchasing: ['ap.vendor', 'purch.po', 'purch.receipt', 'ap.bill', 'ap.payment'],
  inventory: ['inv.item', 'inv.position', 'inv.warehouse'],
  finance: ['ledger.account', 'ledger.journal_entry', 'arch.document', 'arch.journal_line'],
  contracts: ['sub.contract', 'sub.usage', 'sub.bill_run'],
};

export function DocsPage({
  area,
  title,
  more,
  first = false,
}: {
  area: keyof typeof AREAS;
  title: string;
  more: ReactNode;
  /** Show the reports page first (finance: trial balance, P&L, balance sheet). */
  first?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const ui = useUiModules();
  const sources = useSources(ui.data);
  const forms = (AREAS[area] ?? [])
    .map((n) => sources.find((s) => s.name === n))
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const formItems = forms.map((s) => [s.name, loc(s.plural, i18n.language)] as [string, string]);
  const items: [string, string][] = first
    ? [['__more', t('docs.reports')], ...formItems]
    : [...formItems, ['__more', t('docs.more')]];
  const [tab, setTab] = useState('');
  const active = tab && items.some(([k]) => k === tab) ? tab : (items[0]?.[0] ?? '');
  const s = forms.find((f) => f.name === active);
  return (
    <div className="mx-auto max-w-7xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{title}</h1>
      <Tabs value={active} onChange={setTab} items={items} />
      {s && <Screen key={s.name} s={s} ui={ui.data} sources={sources} />}
      {active === '__more' && <div className="-mx-8 -my-7">{more}</div>}
    </div>
  );
}
