import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { call, command, read } from './finance.ts';
import { loadIdentity } from './api.ts';
import { Table, button, input } from './ui.tsx';

/**
 * Israeli regulation (ERP4 Custom): dealer and software numbers, the ITA connection, and
 * allocation numbers per invoice with the four choices after a refusal. Talks only to the API;
 * when the pack is not installed the panel says so.
 */
interface Settings {
  vat_number: string;
  software_number: string;
  environment: 'sandbox' | 'production';
  client_id: string | null;
  has_client_secret: boolean;
  redirect_uri: string | null;
  enabled: boolean;
  connected_until: string | null;
}
interface Allocation {
  invoice_id: string;
  doc_no: string;
  issue_date: string;
  total: string;
  status: string;
  decision: string | null;
  printed_number: string | null;
  error: string | null;
}

export function RegulationPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['regil-status'],
    queryFn: () => call<{ features: string[] }>('/v1/reg-il/status'),
    retry: false,
  });
  const settings = useQuery({
    queryKey: ['regil-settings'],
    queryFn: () => read<Settings | null>('/v1/reg-il/settings'),
    enabled: status.isSuccess,
  });
  const allocations = useQuery({
    queryKey: ['regil-allocations'],
    queryFn: () => read<Allocation[]>('/v1/reg-il/allocations'),
    enabled: status.isSuccess,
  });
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (status.isError) return <div className="text-[13px] text-muted">{t('reg.notInstalled')}</div>;
  const s = settings.data;
  const v = (k: keyof Settings) =>
    (form[k] ?? (s?.[k] as string | boolean | undefined) ?? '') as string;
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg(ok);
      void qc.invalidateQueries();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const label = (a: Allocation) =>
    a.status === 'decided' && a.decision
      ? t(`reg.decision.${a.decision}` as 'reg.decision.cancel')
      : t(`reg.status.${a.status}` as 'reg.status.approved');
  return (
    <div className="flex flex-col gap-4 text-[13px]">
      <p className="text-muted">{t('reg.desc')}</p>
      <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
        <div className="flex flex-wrap items-end gap-2">
          <input
            className={input}
            dir="ltr"
            placeholder={t('reg.vat')}
            value={v('vat_number')}
            onChange={(e) => setForm({ ...form, vat_number: e.target.value })}
          />
          <input
            className={input}
            dir="ltr"
            placeholder={t('reg.software')}
            value={v('software_number')}
            onChange={(e) => setForm({ ...form, software_number: e.target.value })}
          />
          <select
            className={input}
            value={v('environment') || 'sandbox'}
            onChange={(e) => setForm({ ...form, environment: e.target.value })}
          >
            <option value="sandbox">{t('reg.sandbox')}</option>
            <option value="production">{t('reg.production')}</option>
          </select>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <input
            className={input}
            dir="ltr"
            placeholder="Client ID"
            value={v('client_id')}
            onChange={(e) => setForm({ ...form, client_id: e.target.value })}
          />
          <input
            className={input}
            dir="ltr"
            type="password"
            autoComplete="new-password"
            placeholder={s?.has_client_secret ? t('reg.secretSet') : 'Client secret'}
            value={(form['client_secret'] as string) ?? ''}
            onChange={(e) => setForm({ ...form, client_secret: e.target.value })}
          />
          <input
            className={`${input} min-w-72`}
            dir="ltr"
            placeholder="Redirect URI"
            value={v('redirect_uri')}
            onChange={(e) => setForm({ ...form, redirect_uri: e.target.value })}
          />
        </div>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={Boolean(form['enabled'] ?? s?.enabled ?? false)}
            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
          />
          {t('reg.enabled')}
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            className={button}
            disabled={busy || !v('vat_number') || !v('software_number')}
            onClick={() =>
              void act(
                () =>
                  command('regil.configure', {
                    vatNumber: v('vat_number'),
                    softwareNumber: v('software_number'),
                    environment: v('environment') || 'sandbox',
                    ...(v('client_id') ? { clientId: v('client_id') } : {}),
                    ...(form['client_secret'] ? { clientSecret: form['client_secret'] } : {}),
                    ...(v('redirect_uri') ? { redirectUri: v('redirect_uri') } : {}),
                    enabled: Boolean(form['enabled'] ?? s?.enabled ?? false),
                  }),
                t('mod.saved'),
              )
            }
          >
            {t('mod.save')}
          </button>
          <button
            type="button"
            className="h-8 rounded-md border border-input px-3 hover:bg-hover"
            disabled={busy || !s?.client_id}
            onClick={() =>
              void act(async () => {
                const id = await loadIdentity();
                const r = await call<{ url: string }>(
                  `/v1/reg-il/oauth/start?companyId=${id.companyId}`,
                );
                window.open(r.url, '_blank', 'noopener');
              }, t('reg.opened'))
            }
          >
            {t('reg.connect')}
          </button>
        </div>
        <div className="text-xs text-muted">
          {s?.connected_until
            ? t('reg.connectedUntil', { date: s.connected_until.slice(0, 10) })
            : t('reg.notConnected')}
        </div>
      </div>
      <UnifiedFileExport />
      <Pcn874Export />
      {msg && <div className="rounded-md border border-line bg-panel px-3 py-2">{msg}</div>}
      <Table
        cols={[t('ops.docNo'), t('ops.date'), t('ops.total'), t('reg.allocation'), '']}
        rows={(allocations.data ?? []).map((a) => [
          <bdi key="n">{a.doc_no}</bdi>,
          <bdi key="d">{a.issue_date}</bdi>,
          <bdi key="t" className="tabular-nums">
            {Number(a.total).toLocaleString()}
          </bdi>,
          <span key="s">
            {label(a)}{' '}
            {a.printed_number && <bdi className="font-mono text-xs">{a.printed_number}</bdi>}
            {a.error && <span className="text-xs text-danger"> {a.error}</span>}
          </span>,
          <span key="x" className="flex flex-wrap gap-2">
            {(a.status === 'error' || a.status === 'invalid') && (
              <button
                type="button"
                className="text-brand"
                disabled={busy}
                onClick={() =>
                  void act(
                    () => command('regil.requestAllocation', { invoiceId: a.invoice_id }),
                    t('mod.done'),
                  )
                }
              >
                {t('reg.retry')}
              </button>
            )}
            {a.status === 'refused' &&
              (['continue', 'reverse_charge', 'hearing', 'cancel'] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className="text-brand"
                  disabled={busy}
                  onClick={() =>
                    void act(
                      () =>
                        command('regil.decideRefusal', { invoiceId: a.invoice_id, decision: d }),
                      t('mod.done'),
                    )
                  }
                >
                  {t(`reg.decision.${d}` as 'reg.decision.cancel')}
                </button>
              ))}
            {a.status === 'decided' && (a.decision === 'hearing' || a.decision === 'continue') && (
              <button
                type="button"
                className="text-muted"
                disabled={busy}
                onClick={() =>
                  void act(
                    () =>
                      command('regil.requestAllocation', { invoiceId: a.invoice_id, force: true }),
                    t('mod.done'),
                  )
                }
              >
                {t('reg.reRequest')}
              </button>
            )}
          </span>,
        ])}
      />
    </div>
  );
}

/** Unified file 1.31 (מבנה אחיד): pick a range, download the OPENFRMT folder as a ZIP. */
function UnifiedFileExport() {
  const { t } = useTranslation();
  const year = new Date().getFullYear();
  const [range, setRange] = useState({
    from: `${year}-01-01`,
    to: new Date().toISOString().slice(0, 10),
  });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
      <div className="font-medium">{t('reg.unified')}</div>
      <div className="text-xs text-muted">{t('reg.unifiedDesc')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="date"
          className={input}
          value={range.from}
          onChange={(e) => setRange({ ...range, from: e.target.value })}
        />
        <input
          type="date"
          className={input}
          value={range.to}
          onChange={(e) => setRange({ ...range, to: e.target.value })}
        />
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setMsg(null);
            void (async () => {
              try {
                const id = await loadIdentity();
                const qs = new URLSearchParams({ companyId: id.companyId, ...range });
                const res = await fetch(`/v1/reg-il/unified-file.zip?${qs.toString()}`, {
                  headers: {
                    'x-erp4-user': id.userId,
                    'x-erp4-companies': id.companyIds.join(','),
                  },
                });
                if (!res.ok)
                  throw new Error(
                    ((await res.json().catch(() => ({}))) as { message?: string }).message ??
                      res.statusText,
                  );
                const blob = await res.blob();
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download =
                  (res.headers.get('content-disposition') ?? '').match(/filename="([^"]+)"/)?.[1] ??
                  'OPENFRMT.zip';
                a.click();
                URL.revokeObjectURL(a.href);
                setMsg(t('reg.unifiedDone'));
              } catch (err) {
                setMsg((err as Error).message);
              } finally {
                setBusy(false);
              }
            })();
          }}
        >
          {t('reg.unifiedRun')}
        </button>
      </div>
      {msg && <div className="text-xs text-muted">{msg}</div>}
    </div>
  );
}

/** PCN874 (VAT detailed report): header totals = the periodic return, warnings, and the file. */
function Pcn874Export() {
  const { t } = useTranslation();
  const last = new Date();
  last.setMonth(last.getMonth() - 1);
  const [period, setPeriod] = useState(
    `${last.getFullYear()}${String(last.getMonth() + 1).padStart(2, '0')}`,
  );
  const q = useQuery({
    queryKey: ['pcn874', period],
    enabled: /^\d{6}$/.test(period),
    queryFn: () =>
      read<{
        header: {
          taxableSales: string;
          salesVat: string;
          exemptSales: string;
          otherInputVat: string;
          equipmentInputVat: string;
          toPay: string;
          salesRecords: number;
          inputRecords: number;
        };
        warnings: string[];
      }>('/v1/reg-il/pcn874', { period }),
  });
  const h = q.data?.header;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-panel p-3">
      <div className="font-medium">{t('reg.pcn')}</div>
      <div className="text-xs text-muted">{t('reg.pcnDesc')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className={`${input} w-28`}
          dir="ltr"
          placeholder="YYYYMM"
          value={period}
          onChange={(e) => setPeriod(e.target.value.trim())}
        />
        <button
          type="button"
          className={button}
          disabled={!h}
          onClick={() =>
            void (async () => {
              const id = await loadIdentity();
              const qs = new URLSearchParams({ companyId: id.companyId, period });
              const res = await fetch(`/v1/reg-il/pcn874.txt?${qs.toString()}`, {
                headers: { 'x-erp4-user': id.userId, 'x-erp4-companies': id.companyIds.join(',') },
              });
              const a = document.createElement('a');
              a.href = URL.createObjectURL(await res.blob());
              a.download = 'PCN874.TXT';
              a.click();
              URL.revokeObjectURL(a.href);
            })()
          }
        >
          {t('reg.pcnDownload')}
        </button>
      </div>
      {q.error && <div className="text-xs text-danger">{(q.error as Error).message}</div>}
      {h && (
        <Table
          cols={[t('reg.pcnField'), t('ops.amount')]}
          rows={[
            [t('reg.pcnTaxable'), h.taxableSales],
            [t('reg.pcnSalesVat'), h.salesVat],
            [t('reg.pcnExempt'), h.exemptSales],
            [t('reg.pcnInputVat'), h.otherInputVat],
            [t('reg.pcnEquipmentVat'), h.equipmentInputVat],
            [t('reg.pcnToPay'), h.toPay],
            [t('reg.pcnRecords'), `${h.salesRecords} / ${h.inputRecords}`],
          ].map(([k, v]) => [
            k,
            <bdi key="v" className="tabular-nums">
              {v}
            </bdi>,
          ])}
        />
      )}
      {(q.data?.warnings ?? []).map((w) => (
        <div key={w} className="text-xs text-danger" dir="ltr">
          {w}
        </div>
      ))}
    </div>
  );
}
