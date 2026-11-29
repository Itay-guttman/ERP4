import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { call } from './finance.ts';
import { StatusChip, STATUS_HEX } from './status.tsx';
import { button, input, Tabs } from './ui.tsx';

/**
 * The operator's billing console (ERP4 selling itself): MRR, alerts (failed cards, disputes,
 * ending trials), subscriptions with their actions, plans with complex pricing, invoices and the
 * webhook log. Installation admins only; on when ERP4_PLATFORM_BILLING=1.
 */

type Row = Record<string, unknown>;
const STATUS_COLOR: Record<string, string> = {
  active: 'green',
  trialing: 'blue',
  past_due: 'orange',
  unpaid: 'red',
  paused: 'gray',
  canceled: 'gray',
  incomplete: 'yellow',
};
const d = (v: unknown) => (v ? String(v).slice(0, 10) : '');

const post = (path: string, body: unknown) =>
  call(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

export function PlatformBilling() {
  const { t } = useTranslation();
  const status = useQuery({
    queryKey: ['billing-status'],
    queryFn: () =>
      call<{ enabled: boolean; provider: string; configured: Record<string, boolean> }>(
        '/v1/billing/status',
      ),
  });
  const [tab, setTab] = useState<'overview' | 'subs' | 'plans' | 'invoices' | 'events'>('overview');
  if (!status.data?.enabled) return <div className="text-[13px] text-muted">{t('bill.off')}</div>;
  return (
    <div className="grid gap-4 text-[13px]">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
        {t('bill.provider')}: <b className="text-fg">{status.data.provider}</b>
        {Object.entries(status.data.configured).map(([p, ok]) => (
          <span
            key={p}
            className={`rounded px-1.5 py-0.5 ${ok ? 'bg-success/15 text-success' : 'bg-hover'}`}
          >
            {p} {ok ? '✓' : '—'}
          </span>
        ))}
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          ['overview', t('bill.overview')],
          ['subs', t('bill.subs')],
          ['plans', t('bill.plans')],
          ['invoices', t('bill.invoices')],
          ['events', t('bill.events')],
        ]}
      />
      {tab === 'overview' && <Overview />}
      {tab === 'subs' && <Subs />}
      {tab === 'plans' && <Plans />}
      {tab === 'invoices' && <Invoices />}
      {tab === 'events' && <Events />}
    </div>
  );
}

function Overview() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const o = useQuery({
    queryKey: ['billing-overview'],
    queryFn: () =>
      call<{
        mrr: Record<string, string>;
        active: number;
        trialing: number;
        pastDue: number;
        readOnly: number;
        cancelingAtPeriodEnd: number;
        disputes: number;
        churned30d: number;
        alerts: { id: number; kind: string; text: string; created_at: string }[];
      }>('/v1/billing/overview'),
  });
  const x = o.data;
  if (!x) return null;
  const cards: [string, string | number][] = [
    [
      t('bill.mrr'),
      Object.entries(x.mrr)
        .map(([c, v]) => `${Number(v).toLocaleString()} ${c}`)
        .join(' · ') || '0',
    ],
    [t('bill.active'), x.active],
    [t('bill.trialing'), x.trialing],
    [t('bill.pastDue'), x.pastDue],
    [t('bill.readOnly'), x.readOnly],
    [t('bill.canceling'), x.cancelingAtPeriodEnd],
    [t('bill.disputes'), x.disputes],
    [t('bill.churn'), x.churned30d],
  ];
  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {cards.map(([k, v]) => (
          <div key={k} className="rounded-lg border border-line bg-panel p-3">
            <div className="text-[11px] text-muted">{k}</div>
            <div className="text-lg font-semibold tabular-nums">{v}</div>
          </div>
        ))}
      </div>
      <div className="grid gap-1">
        <div className="text-[12px] font-medium text-muted">{t('bill.alerts')}</div>
        {x.alerts.length === 0 && <div className="text-muted">{t('bill.noAlerts')}</div>}
        {x.alerts.map((a) => (
          <div
            key={a.id}
            className="flex items-center gap-2 rounded-md border border-line px-3 py-2"
          >
            <span className="rounded bg-hover px-1.5 py-0.5 text-[11px]">{a.kind}</span>
            <span className="flex-1">{a.text}</span>
            <span className="text-[11px] text-subtle">{d(a.created_at)}</span>
            <button
              type="button"
              className="text-[12px] text-muted hover:text-fg"
              onClick={() =>
                void post(`/v1/billing/alerts/${a.id}/resolve`, {}).then(() =>
                  qc.invalidateQueries({ queryKey: ['billing-overview'] }),
                )
              }
            >
              {t('bill.resolve')}
            </button>
          </div>
        ))}
      </div>
      <Checkout />
    </div>
  );
}

function Checkout() {
  const { t } = useTranslation();
  const plans = useQuery({
    queryKey: ['billing-plans'],
    queryFn: () => call<Row[]>('/v1/billing/plans'),
  });
  const [plan, setPlan] = useState('');
  const [seats, setSeats] = useState('1');
  const [email, setEmail] = useState('');
  const [out, setOut] = useState('');
  return (
    <div className="grid gap-2 rounded-lg border border-line p-3">
      <div className="text-[12px] font-medium">{t('bill.checkout')}</div>
      <div className="flex flex-wrap gap-2">
        <select className={input} value={plan} onChange={(e) => setPlan(e.target.value)}>
          <option value="">{t('bill.plan')}</option>
          {(plans.data ?? []).map((p) => (
            <option key={String(p['id'])} value={String(p['id'])}>
              {String(p['name'])}
            </option>
          ))}
        </select>
        <input
          className={`${input} w-20`}
          dir="ltr"
          value={seats}
          onChange={(e) => setSeats(e.target.value)}
        />
        <input
          className={`${input} w-56`}
          dir="ltr"
          placeholder="customer@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <button
          type="button"
          className={button}
          disabled={!plan}
          onClick={() =>
            void call<{ url: string }>('/v1/billing/checkout', {
              method: 'POST',
              body: JSON.stringify({
                planId: plan,
                seats: Number(seats) || 1,
                ...(email ? { email } : {}),
              }),
            })
              .then((r) => setOut(r.url))
              .catch((e: Error) => setOut(e.message))
          }
        >
          {t('bill.makeLink')}
        </button>
      </div>
      {out && (
        <code dir="ltr" className="select-all break-all font-mono text-[12px]">
          {out}
        </code>
      )}
    </div>
  );
}

function Subs() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const subs = useQuery({
    queryKey: ['billing-subs'],
    queryFn: () => call<Row[]>('/v1/billing/subscriptions'),
  });
  const [msg, setMsg] = useState('');
  const act = (path: string, body: unknown) =>
    post(path, body)
      .then((r) => {
        setMsg(JSON.stringify(r));
        void qc.invalidateQueries({ queryKey: ['billing-subs'] });
      })
      .catch((e: Error) => setMsg(e.message));
  return (
    <div className="grid gap-2">
      {msg && <div className="text-[12px] text-muted">{msg}</div>}
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full text-[12.5px]">
          <thead className="bg-panel text-muted">
            <tr>
              {[
                'bill.customer',
                'bill.plan',
                'bill.status',
                'bill.seats',
                'bill.price',
                'bill.periodEnd',
                'bill.access',
                '',
              ].map((k) => (
                <th key={k} className="border-b border-line px-3 py-2 text-start font-medium">
                  {k ? t(k as never) : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(subs.data ?? []).map((s) => {
              const id = String(s['id']);
              const st = String(s['status']);
              const acc = s['access'] as { access: string; reason: string };
              return (
                <tr key={id} className="border-b border-line last:border-0">
                  <td className="px-3 py-2">
                    <div>{String(s['customer_name'] ?? s['email'] ?? '')}</div>
                    <div className="text-[11px] text-subtle" dir="ltr">
                      {String(s['provider'])} · {String(s['provider_sub_id'])}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    {String(s['plan_name'] ?? s['provider_price'] ?? '')}
                  </td>
                  <td className="px-3 py-2">
                    <StatusChip
                      label={st}
                      hex={STATUS_HEX[STATUS_COLOR[st] ?? 'gray'] as string}
                      style="pill"
                    />
                    {Boolean(s['cancel_at_period_end']) && (
                      <div className="text-[11px] text-orange-500">{t('bill.endsAtPeriod')}</div>
                    )}
                    {Boolean(s['dispute_open']) && (
                      <div className="text-[11px] text-red-500">{t('bill.dispute')}</div>
                    )}
                    {Boolean(s['scheduled_plan_id']) && (
                      <div className="text-[11px] text-muted">
                        → {String(s['scheduled_plan_id'])} {d(s['scheduled_at'])}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{String(s['seats'])}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {s['price'] ? `${String(s['price'])} ${String(s['currency'] ?? '')}` : ''}
                  </td>
                  <td className="px-3 py-2">{d(s['current_period_end'])}</td>
                  <td className="px-3 py-2">
                    <span className={acc.access === 'full' ? 'text-success' : 'text-orange-500'}>
                      {acc.access}
                    </span>
                    <div className="text-[11px] text-subtle">{acc.reason}</div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <select
                      className={`${input} h-7 text-[12px]`}
                      value=""
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === 'end')
                          void act(`/v1/billing/subscriptions/${id}/cancel`, { now: false });
                        if (v === 'now' && window.confirm(t('bill.confirmNow')))
                          void act(`/v1/billing/subscriptions/${id}/cancel`, { now: true });
                        if (v === 'resume') void act(`/v1/billing/subscriptions/${id}/resume`, {});
                        if (v === 'grace')
                          void act(`/v1/billing/subscriptions/${id}/grace`, { days: 7 });
                        if (v === 'change') {
                          const planId = window.prompt(t('bill.newPlan'));
                          const seats = Number(
                            window.prompt(t('bill.newSeats'), String(s['seats'])),
                          );
                          if (planId && seats)
                            void act(`/v1/billing/subscriptions/${id}/change`, { planId, seats });
                        }
                      }}
                    >
                      <option value="">{t('bill.actions')}</option>
                      <option value="change">{t('bill.change')}</option>
                      <option value="end">{t('bill.cancelEnd')}</option>
                      <option value="now">{t('bill.cancelNow')}</option>
                      <option value="resume">{t('bill.resume')}</option>
                      <option value="grace">{t('bill.grace')}</option>
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const SAMPLE = JSON.stringify(
  {
    id: 'business',
    name: 'Business',
    interval: 'month',
    currency: 'ILS',
    pricing: { model: 'per_seat', base: '1490', unit: '99', included_seats: 15 },
    providerPrices: { paddle: 'pri_…', polar: '', stripe: '' },
    features: ['reg-il', 'migration', 'sso'],
    trialDays: 14,
    rank: 2,
  },
  null,
  2,
);

function Plans() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const plans = useQuery({
    queryKey: ['billing-plans'],
    queryFn: () => call<Row[]>('/v1/billing/plans'),
  });
  const [text, setText] = useState(SAMPLE);
  const [msg, setMsg] = useState('');
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="grid content-start gap-2">
        {(plans.data ?? []).map((p) => (
          <button
            key={String(p['id'])}
            type="button"
            className="rounded-lg border border-line p-3 text-start hover:bg-hover"
            onClick={() =>
              setText(
                JSON.stringify(
                  {
                    id: p['id'],
                    name: p['name'],
                    interval: p['interval'],
                    currency: p['currency'],
                    pricing: p['pricing'],
                    providerPrices: p['provider_prices'],
                    features: p['features'],
                    limits: p['limits'],
                    trialDays: p['trial_days'],
                    rank: p['rank'],
                    active: p['active'],
                  },
                  null,
                  2,
                ),
              )
            }
          >
            <div className="font-medium">{String(p['name'])}</div>
            <div className="text-[11px] text-muted" dir="ltr">
              {String(p['id'])} · {String(p['interval'])} · {String(p['currency'])} ·{' '}
              {(p['pricing'] as { model: string }).model}
            </div>
          </button>
        ))}
        <div className="text-[11px] text-subtle">{t('bill.plansHint')}</div>
      </div>
      <div className="grid gap-2">
        <textarea
          dir="ltr"
          className={`${input} h-80 py-2 font-mono text-[12px]`}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={button}
            onClick={() => {
              try {
                void post('/v1/billing/plans', JSON.parse(text))
                  .then((r) => {
                    setMsg(JSON.stringify(r));
                    void qc.invalidateQueries({ queryKey: ['billing-plans'] });
                  })
                  .catch((e: Error) => setMsg(e.message));
              } catch {
                setMsg('JSON');
              }
            }}
          >
            {t('bill.savePlan')}
          </button>
          <span className="text-[12px] text-muted">{msg}</span>
        </div>
      </div>
    </div>
  );
}

function Invoices() {
  const { t } = useTranslation();
  const inv = useQuery({
    queryKey: ['billing-invoices'],
    queryFn: () => call<Row[]>('/v1/billing/invoices'),
  });
  const [msg, setMsg] = useState('');
  return (
    <div className="grid gap-2">
      {msg && <div className="text-[12px] text-muted">{msg}</div>}
      {(inv.data ?? []).map((i) => (
        <div
          key={String(i['id'])}
          className="flex flex-wrap items-center gap-3 rounded-md border border-line px-3 py-2 text-[12.5px]"
        >
          <span dir="ltr" className="font-mono text-[11px] text-subtle">
            {String(i['provider_invoice_id'])}
          </span>
          <span>{String(i['status'])}</span>
          <span className="tabular-nums">
            {String(i['amount'])} {String(i['currency'] ?? '')}
          </span>
          {Number(i['refunded']) > 0 && (
            <span className="text-orange-500">−{String(i['refunded'])}</span>
          )}
          {Number(i['attempt_count']) > 0 && (
            <span className="text-muted">{t('bill.attempts', { n: i['attempt_count'] })}</span>
          )}
          <span className="ms-auto text-subtle">{d(i['paid_at'] ?? i['created_at'])}</span>
          {(i['status'] === 'paid' || i['status'] === 'partially_refunded') && (
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 hover:bg-hover"
              onClick={() => {
                const amount = window.prompt(t('bill.refundAmount'), '');
                if (amount === null) return;
                const reason = window.prompt(t('bill.refundReason'), '') ?? '';
                if (!reason) return;
                void post('/v1/billing/refund', {
                  invoiceId: i['id'],
                  reason,
                  ...(amount ? { amount } : {}),
                })
                  .then(() => setMsg(t('bill.refundSent')))
                  .catch((e: Error) => setMsg(e.message));
              }}
            >
              {t('bill.refund')}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function Events() {
  const ev = useQuery({
    queryKey: ['billing-events'],
    queryFn: () => call<Row[]>('/v1/billing/events'),
  });
  return (
    <div className="grid gap-1 font-mono text-[11.5px]" dir="ltr">
      {(ev.data ?? []).map((e) => (
        <div key={String(e['id'])} className="flex gap-3">
          <span
            className={
              e['error'] ? 'text-danger' : e['processed_at'] ? 'text-success' : 'text-muted'
            }
          >
            ●
          </span>
          <span>{String(e['provider'])}</span>
          <span>{String(e['type'])}</span>
          <span className="text-subtle">{String(e['received_at']).slice(0, 19)}</span>
          {Boolean(e['error']) && <span className="text-danger">{String(e['error'])}</span>}
        </div>
      ))}
    </div>
  );
}
