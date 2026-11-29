import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MessageKey } from '@erp4/i18n';
import { command, read, today } from './finance.ts';
import { loadIdentity } from './api.ts';

import { Table, Tabs, button, input, num } from './ui.tsx';
import { PurchaseOrders, SalesOrders } from './OperationsPages.tsx';

/** Finance: trial balance, P&L and balance sheet straight from the ledger (spec 4.5). */
export function FinancePage() {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<'tb' | 'pl' | 'bs'>('tb');
  const [asOf, setAsOf] = useState(today());
  const tb = useQuery({
    queryKey: ['tb', asOf],
    queryFn: () =>
      read<{
        rows: {
          code: string;
          name_he: string;
          name_en: string;
          debit: string;
          credit: string;
          balance: string;
        }[];
        totalDebit: string;
        totalCredit: string;
      }>('/v1/ledger/trial-balance', { asOf }),
  });
  const pl = useQuery({
    queryKey: ['pl', asOf],
    queryFn: () =>
      read<{ income: string; expenses: string; profit: string }>('/v1/ledger/profit-and-loss', {
        from: `${asOf.slice(0, 4)}-01-01`,
        to: asOf,
      }),
  });
  const bs = useQuery({
    queryKey: ['bs', asOf],
    queryFn: () =>
      read<{ assets: string; liabilities: string; equity: string; currentEarnings: string }>(
        '/v1/ledger/balance-sheet',
        { asOf },
      ),
  });
  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="text-lg font-semibold tracking-tight">{t('fin.title')}</h1>
        <label className="ms-auto flex items-center gap-2 text-sm text-muted">
          {t('fin.asOf')}
          <input
            type="date"
            className={input}
            value={asOf}
            onChange={(e) => setAsOf(e.target.value)}
          />
        </label>
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['tb', t('fin.tb')],
          ['pl', t('fin.pl')],
          ['bs', t('fin.bs')],
        ]}
      />
      {tab === 'tb' &&
        tb.data &&
        (tb.data.rows.length ? (
          <Table
            cols={[t('fin.code'), t('fin.name'), t('fin.debit'), t('fin.credit'), t('fin.balance')]}
            rows={[
              ...tb.data.rows.map((r) => [
                <bdi key="c">{r.code}</bdi>,
                i18n.language === 'he' ? r.name_he : r.name_en,
                num(r.debit),
                num(r.credit),
                num(r.balance),
              ]),
              [
                <strong key="t">{t('fin.total')}</strong>,
                '',
                num(tb.data.totalDebit),
                num(tb.data.totalCredit),
                '',
              ],
            ]}
          />
        ) : (
          <div className="text-sm text-muted">{t('fin.empty')}</div>
        ))}
      {tab === 'pl' && pl.data && (
        <Table
          cols={['', '']}
          rows={[
            [t('fin.income'), num(pl.data.income)],
            [t('fin.expenses'), num(pl.data.expenses)],
            [<strong key="p">{t('fin.profit')}</strong>, num(pl.data.profit)],
          ]}
        />
      )}
      {tab === 'bs' && bs.data && (
        <Table
          cols={['', '']}
          rows={[
            [t('fin.assets'), num(bs.data.assets)],
            [t('fin.liabilities'), num(bs.data.liabilities)],
            [t('fin.equity'), num(bs.data.equity)],
            [t('fin.earnings'), num(bs.data.currentEarnings)],
          ]}
        />
      )}
    </div>
  );
}

interface Party {
  id: string;
  code: string;
  name_he: string;
  name_en: string;
  currency: string;
}

/** Sales: customers, tax invoices (posted to the ledger on issue) and aging. */
export function SalesPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'orders' | 'invoices' | 'customers' | 'aging'>('orders');
  const customers = useQuery({
    queryKey: ['customers'],
    queryFn: () => read<Party[]>('/v1/ar/customers'),
  });
  const invoices = useQuery({
    queryKey: ['invoices'],
    queryFn: () =>
      read<
        {
          id: string;
          doc_no: string;
          customer_id: string;
          issue_date: string;
          currency: string;
          subtotal: string;
          vat_amount: string;
          total: string;
        }[]
      >('/v1/ar/invoices'),
  });
  const agingQ = useQuery({
    queryKey: ['ar-aging'],
    queryFn: () =>
      read<
        {
          id: string;
          docNo: number;
          customerId: string;
          currency: string;
          open: string;
          daysPastDue: number;
        }[]
      >('/v1/ar/aging', { asOf: today() }),
  });
  const name = (id: string) => {
    const c = customers.data?.find((x) => x.id === id);
    return c ? (i18n.language === 'he' ? c.name_he : c.name_en) : '';
  };
  const [msg, setMsg] = useState<string | null>(null);
  const [cust, setCust] = useState({ code: '', nameHe: '', nameEn: '', currency: 'ILS' });
  const [inv, setInv] = useState({
    customerId: '',
    issueDate: today(),
    description: '',
    quantity: '1',
    unitPrice: '',
    taxCode: 'VAT',
  });
  const refresh = () => {
    for (const k of ['customers', 'invoices', 'ar-aging', 'tb'])
      void qc.invalidateQueries({ queryKey: [k] });
  };
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setMsg(null);
      await fn();
      setMsg(ok);
      refresh();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('sales.title')}</h1>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['orders', t('ops.salesOrders')],
          ['invoices', t('sales.invoices')],
          ['customers', t('sales.customers')],
          ['aging', t('sales.aging')],
        ]}
      />
      {msg && (
        <div className="mb-4 rounded-md border border-line bg-panel px-3 py-2 text-[13px]">
          {msg}
        </div>
      )}
      {tab === 'orders' && <SalesOrders />}
      {tab === 'customers' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <input
              className={input}
              placeholder={t('sales.code')}
              value={cust.code}
              onChange={(e) => setCust({ ...cust, code: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('sales.nameHe')}
              value={cust.nameHe}
              onChange={(e) => setCust({ ...cust, nameHe: e.target.value })}
            />
            <input
              className={input}
              dir="ltr"
              placeholder={t('sales.nameEn')}
              value={cust.nameEn}
              onChange={(e) => setCust({ ...cust, nameEn: e.target.value })}
            />
            <select
              className={input}
              value={cust.currency}
              onChange={(e) => setCust({ ...cust, currency: e.target.value })}
            >
              {['ILS', 'USD', 'EUR'].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <button
              type="button"
              className={button}
              disabled={!cust.code || !cust.nameHe}
              onClick={() =>
                void run(
                  () =>
                    command('ar.createCustomer', { ...cust, nameEn: cust.nameEn || cust.nameHe }),
                  t('sales.save'),
                )
              }
            >
              {t('sales.newCustomer')}
            </button>
          </div>
          <Table
            cols={[t('sales.code'), t('sales.customer'), t('sales.currency')]}
            rows={(customers.data ?? []).map((c) => [
              <bdi key="c">{c.code}</bdi>,
              i18n.language === 'he' ? c.name_he : c.name_en,
              c.currency,
            ])}
          />
        </div>
      )}
      {tab === 'invoices' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <select
              className={input}
              value={inv.customerId}
              onChange={(e) => setInv({ ...inv, customerId: e.target.value })}
            >
              <option value="">{t('sales.customer')}</option>
              {(customers.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {i18n.language === 'he' ? c.name_he : c.name_en}
                </option>
              ))}
            </select>
            <input
              type="date"
              className={input}
              value={inv.issueDate}
              onChange={(e) => setInv({ ...inv, issueDate: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('sales.description')}
              value={inv.description}
              onChange={(e) => setInv({ ...inv, description: e.target.value })}
            />
            <input
              className={`${input} w-20`}
              dir="ltr"
              placeholder={t('sales.qty')}
              value={inv.quantity}
              onChange={(e) => setInv({ ...inv, quantity: e.target.value })}
            />
            <input
              className={`${input} w-28`}
              dir="ltr"
              placeholder={t('sales.price')}
              value={inv.unitPrice}
              onChange={(e) => setInv({ ...inv, unitPrice: e.target.value })}
            />
            <select
              className={input}
              value={inv.taxCode}
              onChange={(e) => setInv({ ...inv, taxCode: e.target.value })}
            >
              {['VAT', 'EXEMPT', 'ZERO'].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <button
              type="button"
              className={button}
              disabled={!inv.customerId || !inv.description || !inv.unitPrice}
              onClick={() => {
                const c = customers.data?.find((x) => x.id === inv.customerId);
                void run(
                  () =>
                    command('ar.issueInvoice', {
                      customerId: inv.customerId,
                      issueDate: inv.issueDate,
                      currency: c?.currency ?? 'ILS',
                      lines: [
                        {
                          description: inv.description,
                          quantity: inv.quantity,
                          unitPrice: inv.unitPrice,
                          taxCode: inv.taxCode,
                        },
                      ],
                    }),
                  t('sales.issued'),
                );
              }}
            >
              {t('sales.issue')}
            </button>
          </div>
          <Table
            cols={[
              t('sales.docNo'),
              t('sales.date'),
              t('sales.customer'),
              t('sales.subtotal'),
              t('sales.vat'),
              t('sales.total'),
            ]}
            rows={(invoices.data ?? []).map((r) => [
              <bdi key="n">{r.doc_no}</bdi>,
              <bdi key="d">{r.issue_date}</bdi>,
              name(r.customer_id),
              num(r.subtotal),
              num(r.vat_amount),
              <span key="t">
                {num(r.total)} {r.currency}
              </span>,
            ])}
          />
        </div>
      )}
      {tab === 'aging' && (
        <Table
          cols={[t('sales.docNo'), t('sales.customer'), t('sales.open'), t('sales.days')]}
          rows={(agingQ.data ?? []).map((r) => [
            <bdi key="n">{r.docNo}</bdi>,
            name(r.customerId),
            <span key="o">
              {num(r.open)} {r.currency}
            </span>,
            r.daysPastDue,
          ])}
        />
      )}
    </div>
  );
}

/** Purchasing: vendors with withholding status, vendor bills (allocation-number rule) and aging. */
export function PurchasingPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'orders' | 'bills' | 'vendors' | 'aging'>('orders');
  const vendors = useQuery({
    queryKey: ['vendors'],
    queryFn: () => read<(Party & { withholding_status: string })[]>('/v1/ap/vendors'),
  });
  const bills = useQuery({
    queryKey: ['bills'],
    queryFn: () =>
      read<
        {
          id: string;
          doc_no: string;
          vendor_id: string;
          vendor_invoice_no: string;
          bill_date: string;
          currency: string;
          total: string;
          vat_deductible: boolean;
        }[]
      >('/v1/ap/bills'),
  });
  const accounts = useQuery({
    queryKey: ['accounts'],
    queryFn: () =>
      read<{ id: string; code: string; name_he: string; name_en: string; type: string }[]>(
        '/v1/ledger/accounts',
      ),
  });
  const agingQ = useQuery({
    queryKey: ['ap-aging'],
    queryFn: () =>
      read<
        {
          id: string;
          docNo: number;
          vendorId: string;
          currency: string;
          open: string;
          daysPastDue: number;
        }[]
      >('/v1/ap/aging', { asOf: today() }),
  });
  const name = (id: string) => {
    const v = vendors.data?.find((x) => x.id === id);
    return v ? (i18n.language === 'he' ? v.name_he : v.name_en) : '';
  };
  const [msg, setMsg] = useState<string | null>(null);
  const [ven, setVen] = useState({
    code: '',
    nameHe: '',
    nameEn: '',
    currency: 'ILS',
    withholdingStatus: 'exempt',
  });
  const [bill, setBill] = useState({
    vendorId: '',
    vendorInvoiceNo: '',
    billDate: today(),
    description: '',
    expenseAccountId: '',
    amount: '',
    taxCode: 'VAT',
    allocationNumber: '',
  });
  const refresh = () => {
    for (const k of ['vendors', 'bills', 'ap-aging', 'tb'])
      void qc.invalidateQueries({ queryKey: [k] });
  };
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try {
      setMsg(null);
      await fn();
      setMsg(ok);
      refresh();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  void loadIdentity;
  return (
    <div className="mx-auto max-w-6xl px-8 py-7">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('purch.title')}</h1>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['orders', t('ops.purchaseOrders')],
          ['bills', t('purch.bills')],
          ['vendors', t('purch.vendors')],
          ['aging', t('purch.aging')],
        ]}
      />
      {msg && (
        <div className="mb-4 rounded-md border border-line bg-panel px-3 py-2 text-[13px]">
          {msg}
        </div>
      )}
      {tab === 'vendors' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <input
              className={input}
              placeholder={t('sales.code')}
              value={ven.code}
              onChange={(e) => setVen({ ...ven, code: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('sales.nameHe')}
              value={ven.nameHe}
              onChange={(e) => setVen({ ...ven, nameHe: e.target.value })}
            />
            <input
              className={input}
              dir="ltr"
              placeholder={t('sales.nameEn')}
              value={ven.nameEn}
              onChange={(e) => setVen({ ...ven, nameEn: e.target.value })}
            />
            <select
              className={input}
              value={ven.currency}
              onChange={(e) => setVen({ ...ven, currency: e.target.value })}
            >
              {['ILS', 'USD', 'EUR'].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <select
              className={input}
              value={ven.withholdingStatus}
              onChange={(e) => setVen({ ...ven, withholdingStatus: e.target.value })}
            >
              <option value="exempt">{t('purch.wh.exempt')}</option>
              <option value="certificate">{t('purch.wh.certificate')}</option>
              <option value="subject">{t('purch.wh.subject')}</option>
            </select>
            <button
              type="button"
              className={button}
              disabled={!ven.code || !ven.nameHe}
              onClick={() =>
                void run(
                  () => command('ap.createVendor', { ...ven, nameEn: ven.nameEn || ven.nameHe }),
                  t('sales.save'),
                )
              }
            >
              {t('purch.newVendor')}
            </button>
          </div>
          <Table
            cols={[t('sales.code'), t('purch.vendor'), t('sales.currency'), t('purch.withholding')]}
            rows={(vendors.data ?? []).map((v) => [
              <bdi key="c">{v.code}</bdi>,
              i18n.language === 'he' ? v.name_he : v.name_en,
              v.currency,
              t(`purch.wh.${v.withholding_status}` as MessageKey),
            ])}
          />
        </div>
      )}
      {tab === 'orders' && <PurchaseOrders />}
      {tab === 'bills' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-panel p-3">
            <select
              className={input}
              value={bill.vendorId}
              onChange={(e) => setBill({ ...bill, vendorId: e.target.value })}
            >
              <option value="">{t('purch.vendor')}</option>
              {(vendors.data ?? []).map((v) => (
                <option key={v.id} value={v.id}>
                  {i18n.language === 'he' ? v.name_he : v.name_en}
                </option>
              ))}
            </select>
            <input
              className={input}
              dir="ltr"
              placeholder={t('purch.invoiceNo')}
              value={bill.vendorInvoiceNo}
              onChange={(e) => setBill({ ...bill, vendorInvoiceNo: e.target.value })}
            />
            <input
              type="date"
              className={input}
              value={bill.billDate}
              onChange={(e) => setBill({ ...bill, billDate: e.target.value })}
            />
            <input
              className={input}
              placeholder={t('sales.description')}
              value={bill.description}
              onChange={(e) => setBill({ ...bill, description: e.target.value })}
            />
            <select
              className={input}
              value={bill.expenseAccountId}
              onChange={(e) => setBill({ ...bill, expenseAccountId: e.target.value })}
            >
              <option value="">{t('purch.expense')}</option>
              {(accounts.data ?? [])
                .filter((a) => a.type === 'expense' || a.type === 'asset')
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {i18n.language === 'he' ? a.name_he : a.name_en}
                  </option>
                ))}
            </select>
            <input
              className={`${input} w-28`}
              dir="ltr"
              placeholder={t('sales.subtotal')}
              value={bill.amount}
              onChange={(e) => setBill({ ...bill, amount: e.target.value })}
            />
            <input
              className={`${input} w-36`}
              dir="ltr"
              placeholder={t('purch.allocation')}
              value={bill.allocationNumber}
              onChange={(e) => setBill({ ...bill, allocationNumber: e.target.value })}
            />
            <button
              type="button"
              className={button}
              disabled={
                !bill.vendorId || !bill.vendorInvoiceNo || !bill.expenseAccountId || !bill.amount
              }
              onClick={() => {
                const v = vendors.data?.find((x) => x.id === bill.vendorId);
                void run(
                  () =>
                    command('ap.recordBill', {
                      vendorId: bill.vendorId,
                      vendorInvoiceNo: bill.vendorInvoiceNo,
                      billDate: bill.billDate,
                      currency: v?.currency ?? 'ILS',
                      ...(bill.allocationNumber ? { allocationNumber: bill.allocationNumber } : {}),
                      lines: [
                        {
                          description: bill.description || bill.vendorInvoiceNo,
                          expenseAccountId: bill.expenseAccountId,
                          amount: bill.amount,
                          taxCode: bill.taxCode,
                        },
                      ],
                    }),
                  t('purch.recorded'),
                );
              }}
            >
              {t('purch.record')}
            </button>
          </div>
          <Table
            cols={[
              t('sales.docNo'),
              t('sales.date'),
              t('purch.vendor'),
              t('purch.invoiceNo'),
              t('sales.total'),
              t('sales.vat'),
            ]}
            rows={(bills.data ?? []).map((r) => [
              <bdi key="n">{r.doc_no}</bdi>,
              <bdi key="d">{r.bill_date}</bdi>,
              name(r.vendor_id),
              <bdi key="i">{r.vendor_invoice_no}</bdi>,
              <span key="t">
                {num(r.total)} {r.currency}
              </span>,
              r.vat_deductible ? t('purch.deductible') : t('purch.notDeductible'),
            ])}
          />
        </div>
      )}
      {tab === 'aging' && (
        <Table
          cols={[t('sales.docNo'), t('purch.vendor'), t('sales.open'), t('sales.days')]}
          rows={(agingQ.data ?? []).map((r) => [
            <bdi key="n">{r.docNo}</bdi>,
            name(r.vendorId),
            <span key="o">
              {num(r.open)} {r.currency}
            </span>,
            r.daysPastDue,
          ])}
        />
      )}
    </div>
  );
}

/** Connections: a ready MCP config for Claude Code, Codex or Cursor (spec 7.1). */
export function ConnectionsPage() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const snippet = JSON.stringify(
    {
      mcpServers: {
        erp4: { type: 'http', url: `${window.location.origin.replace(':5173', ':3000')}/mcp` },
      },
    },
    null,
    2,
  );
  return (
    <div className="max-w-2xl p-6">
      <h1 className="mb-5 text-lg font-semibold tracking-tight">{t('conn.title')}</h1>
      <div className="rounded-xl border border-line bg-panel p-4">
        <div className="font-medium">{t('conn.mcp')}</div>
        <div className="mb-3 text-sm text-muted">{t('conn.mcp.desc')}</div>
        <pre dir="ltr" className="overflow-x-auto rounded-md bg-ink p-3 text-xs">
          {snippet}
        </pre>
        <button
          type="button"
          className={`${button} mt-3`}
          onClick={() => {
            void navigator.clipboard.writeText(snippet);
            setCopied(true);
          }}
        >
          {copied ? t('conn.copied') : t('conn.copy')}
        </button>
      </div>
    </div>
  );
}
