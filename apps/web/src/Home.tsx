import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { read } from './finance.ts';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ArrowUp,
  BarChart3,
  Bot,
  FileInput,
  LayoutPanelTop,
  ShieldCheck,
  Table2,
  Terminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { MessageKey } from '@erp4/i18n';
import { api, type AiPlanResult, type PlanOp } from './api.ts';

const TILES: {
  title: MessageKey;
  desc: MessageKey;
  icon: LucideIcon;
  action?: 'table' | 'migrate';
}[] = [
  {
    title: 'home.tile.screen',
    desc: 'home.tile.screen.desc',
    icon: LayoutPanelTop,
    action: 'table',
  },
  { title: 'home.tile.table', desc: 'home.tile.table.desc', icon: Table2, action: 'table' },
  { title: 'home.tile.report', desc: 'home.tile.report.desc', icon: BarChart3 },
  { title: 'home.tile.workflow', desc: 'home.tile.workflow.desc', icon: Workflow },
  { title: 'home.tile.aiWorker', desc: 'home.tile.aiWorker.desc', icon: Bot },
  { title: 'home.tile.import', desc: 'home.tile.import.desc', icon: FileInput, action: 'migrate' },
];

const EXAMPLES: MessageKey[] = [
  'home.example.containers',
  'home.example.match',
  'home.example.credit',
];

/** Chat-first home (spec 5.4): the composer is the main way to build and work. */
export function Home({
  onBuildTable,
  onMigrate,
  onSettings,
  onOpen,
}: {
  onBuildTable: () => void;
  onMigrate: () => void;
  onSettings: () => void;
  onOpen: (page: 'sales' | 'purchasing' | 'inventory' | 'finance') => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);

  /** A question from the planner is answered by the next message, sent with the conversation so far. */
  const ask = async (msg: string) => {
    const lastAsk = turns.at(-1);
    const prompt =
      lastAsk?.result?.kind === 'clarify'
        ? `${lastAsk.prompt}\n\nQuestions: ${lastAsk.result.questions.join(' | ')}\nAnswer: ${msg}`.slice(
            -4000,
          )
        : msg.slice(0, 4000);
    setTurns((ts) => [...ts, { text: msg, prompt }]);
    setText('');
    setBusy(true);
    try {
      const result = await api.aiPlan(prompt);
      setTurns((ts) => ts.map((x, i) => (i === ts.length - 1 ? { ...x, result } : x)));
    } catch (err) {
      const e = err as Error & { body?: { error?: string } };
      setTurns((ts) =>
        ts.map((x, i) =>
          i === ts.length - 1
            ? {
                ...x,
                error: e.message,
                needsSetup: e.body?.error === 'ai_unavailable',
                outOfCredits: e.body?.error === 'ai_credits_exhausted',
              }
            : x,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dot-grid min-h-full">
      <div className="mx-auto flex max-w-3xl flex-col gap-10 px-6 py-8">
        <div className="flex items-center gap-3 rounded-lg border border-line bg-panel px-4 py-2.5">
          <Terminal size={16} strokeWidth={1.75} className="text-muted" />
          <div>
            <div className="text-[13px] font-medium">{t('home.mcpBanner')}</div>
            <div className="text-xs text-muted">{t('home.mcpBanner.desc')}</div>
          </div>
        </div>

        <div className="flex flex-col items-center gap-5 pt-8">
          <div className="orb relative h-12 w-12" />
          <h1 className="text-2xl font-semibold tracking-tight">{t('home.title')}</h1>
          <form
            className="w-full rounded-xl border border-line bg-panel p-3 shadow-sm"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim() && !busy) void ask(text.trim());
            }}
          >
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={3}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim() && !busy) {
                  e.preventDefault();
                  void ask(text.trim());
                }
              }}
              placeholder={t('home.placeholder')}
              className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-subtle"
            />
            <div className="flex items-center justify-end pt-1">
              <button
                type="submit"
                aria-label={t('home.send')}
                className="grid h-7 w-7 place-items-center rounded-md bg-primary text-primary-fg disabled:opacity-30"
                disabled={!text.trim() || busy}
              >
                <ArrowUp size={15} strokeWidth={2} />
              </button>
            </div>
          </form>
          <div className="-mt-2 flex items-center gap-1.5 text-xs text-muted">
            <ShieldCheck size={13} strokeWidth={1.75} />
            {t('home.promise')}
          </div>
          {turns.map((turn, i) => (
            <TurnCard
              key={i}
              turn={turn}
              pending={busy && i === turns.length - 1}
              onSettings={onSettings}
            />
          ))}
        </div>

        <Kpis onOpen={onOpen} />

        <section>
          <h2 className="mb-2.5 text-[13px] text-muted">{t('home.startScratch')}</h2>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
            {TILES.map((tile) => {
              const Icon = tile.icon;
              return (
                <button
                  key={tile.title}
                  type="button"
                  onClick={() =>
                    tile.action === 'table'
                      ? onBuildTable()
                      : tile.action === 'migrate'
                        ? onMigrate()
                        : undefined
                  }
                  className="flex items-start gap-3 rounded-lg border border-line bg-panel p-3 text-start transition-colors hover:bg-hover"
                >
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-line text-muted">
                    <Icon size={15} strokeWidth={1.75} />
                  </span>
                  <span>
                    <span className="block text-[13px] font-medium">{t(tile.title)}</span>
                    <span className="block text-xs text-muted">{t(tile.desc)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <section>
          <h2 className="mb-2.5 text-[13px] text-muted">{t('home.examples')}</h2>
          <div className="grid gap-2 md:grid-cols-3">
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => setText(t(ex))}
                className="rounded-lg border border-line bg-panel p-3 text-start text-[13px] transition-colors hover:bg-hover"
              >
                {t(ex)}
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

export interface Turn {
  text: string;
  prompt: string;
  result?: AiPlanResult;
  error?: string;
  needsSetup?: boolean;
  /** The free monthly AI credits are used up: upgrade, or connect your own model. */
  outOfCredits?: boolean;
}

/** Where "upgrade" leads (ERP4's pricing page). */
export const UPGRADE_URL: string =
  (import.meta.env['VITE_ERP4_UPGRADE_URL'] as string | undefined) ?? 'https://erp-4.com/pricing';

function opLine(op: PlanOp, lang: 'he' | 'en'): string {
  const l = (x?: { he: string; en: string }) => (x ? x[lang] : '');
  const fields = (op.fields ?? []).map((f) => `${l(f.label)} (${f.type})`).join(', ');
  switch (op.op) {
    case 'add_entity':
    case 'add_child_entity':
      return `+ ${l(op.label)}${fields ? `: ${fields}` : ''}`;
    case 'add_field':
      return typeof op.field === 'object'
        ? `+ ${op.entity}.${l(op.field.label)} (${op.field.type})`
        : '';
    case 'add_form':
      return `+ ${l(op.label)} (${op.form})`;
    default:
      return `~ ${op.entity ?? ''}${typeof op.field === 'string' ? `.${op.field}` : ''} → ${l(op.label)}`;
  }
}

export function TurnCard({
  turn,
  pending,
  onSettings,
}: {
  turn: Turn;
  pending: boolean;
  onSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const lang = i18n.language === 'en' ? 'en' : 'he';
  const [state, setState] = useState<'idle' | 'applying' | 'done' | 'dismissed'>('idle');
  const [issues, setIssues] = useState<string[]>([]);
  /** Approval already recorded: a retry only applies. */
  const [approved, setApproved] = useState(false);
  const r = turn.result;
  return (
    <div className="w-full rounded-lg border border-line bg-panel p-4 text-[13px]">
      <div className="mb-3 rounded-md bg-hover p-3 whitespace-pre-wrap">{turn.text}</div>
      {pending && <div className="text-muted">{t('chat.thinking')}</div>}
      {turn.error && (
        <div className="flex flex-col items-start gap-2">
          <div className="text-muted">
            {turn.outOfCredits
              ? t('chat.outOfCredits')
              : turn.needsSetup
                ? t('chat.noProvider')
                : turn.error}
          </div>
          {(turn.needsSetup || turn.outOfCredits) && (
            <div className="flex flex-wrap gap-2">
              {turn.outOfCredits && (
                <a
                  href={UPGRADE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-md bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-fg"
                >
                  {t('chat.upgrade')}
                </a>
              )}
              <button
                type="button"
                onClick={onSettings}
                className="rounded-md border border-line px-3 py-1.5 text-[12px] hover:bg-hover"
              >
                {t('chat.connectOwn')}
              </button>
            </div>
          )}
        </div>
      )}
      {r?.kind === 'clarify' && (
        <div>
          <div className="mb-1 text-muted">{t('chat.clarify')}</div>
          <ul className="list-disc ps-5">
            {r.questions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </div>
      )}
      {r?.kind === 'unsupported' && <div className="text-muted">{r.reason}</div>}
      {r?.kind === 'answer' && <AnswerView r={r} />}
      {r?.kind === 'rejected' && (
        <div>
          <div className="mb-1 text-muted">{t('chat.rejected')}</div>
          <ul className="list-disc ps-5 text-xs text-muted">
            {r.issues.slice(0, 5).map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
      {r?.kind === 'plan' && (
        <div className="flex flex-col gap-3">
          <div>
            <div className="font-medium">{r.plan.title}</div>
            <div className="text-xs text-muted">{t('chat.preview')}</div>
          </div>
          <ul className="flex flex-col gap-1 rounded-md border border-line p-3 font-mono text-xs">
            {r.plan.operations.map((op, i) => (
              <li key={i}>{opLine(op, lang)}</li>
            ))}
          </ul>
          {r.changeset.status === 'rejected' && (
            <div className="text-xs text-red-500">
              {r.changeset.issues.map((x) => x.message).join('; ')}
            </div>
          )}
          {issues.length > 0 && <div className="text-xs text-red-500">{issues.join('; ')}</div>}
          {state === 'done' ? (
            <div className="text-emerald-600">{t('chat.applied')}</div>
          ) : state === 'dismissed' ? (
            <div className="text-muted">{t('chat.dismissed')}</div>
          ) : (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={state === 'applying' || !r.changeset.id || !r.changeset.planHash}
                onClick={async () => {
                  setState('applying');
                  const res = await api.applyChangeset(
                    r.changeset.id as string,
                    r.changeset.planHash as string,
                    approved,
                  );
                  if ('approved' in res && res.approved) setApproved(true);
                  if (res.ok) {
                    setState('done');
                    void qc.invalidateQueries();
                  } else {
                    setIssues(res.issues);
                    setState('idle');
                  }
                }}
                className="rounded-md bg-primary px-3 py-1.5 text-primary-fg disabled:opacity-40"
              >
                {state === 'applying' ? t('chat.applying') : t('chat.approve')}
              </button>
              <button
                type="button"
                onClick={() => setState('dismissed')}
                className="rounded-md border border-line px-3 py-1.5 hover:bg-hover"
              >
                {t('chat.dismiss')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AnswerView({ r }: { r: Extract<AiPlanResult, { kind: 'answer' }> }) {
  const { t } = useTranslation();
  const rows = Array.isArray(r.rows) ? (r.rows as Record<string, unknown>[]) : [];
  const cols = rows.length
    ? Object.keys(rows[0] ?? {})
        .filter((k) => !k.endsWith('_id') && k !== 'id')
        .slice(0, 6)
    : [];
  return (
    <div className="flex flex-col gap-2">
      <div className="whitespace-pre-wrap">{r.text}</div>
      {rows.length > 0 && cols.length > 0 && (
        <div className="max-h-64 overflow-auto rounded-md border border-line">
          <table className="w-full text-xs">
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c} className="border-b border-line px-2 py-1 text-start font-medium">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 20).map((row, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c} className="border-b border-line px-2 py-1">
                      {String(row[c] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="text-xs text-subtle" dir="auto">
        {t('chat.source', { query: r.query })}
      </div>
    </div>
  );
}

/** Key figures, each opening its screen. */
function Kpis({
  onOpen,
}: {
  onOpen: (page: 'sales' | 'purchasing' | 'inventory' | 'finance') => void;
}) {
  const { t } = useTranslation();
  const q = useQuery({
    queryKey: ['entity', 'dash'],
    queryFn: () => read<Record<string, string>>('/v1/dash/kpis'),
  });
  const k = q.data;
  if (!k) return null;
  const money = (v: string | undefined) =>
    Number(v ?? 0).toLocaleString(undefined, { maximumFractionDigits: 0 });
  const tiles: {
    label: MessageKey;
    value: string;
    sub?: string | undefined;
    page: 'sales' | 'purchasing' | 'inventory' | 'finance';
    warn?: boolean;
  }[] = [
    {
      label: 'kpi.sales',
      value: money(k['sales_month']),
      page: 'sales',
    },
    {
      label: 'kpi.openOrders',
      value: money(k['open_orders_value']),
      sub: t('kpi.count', { n: k['open_orders'] }),
      page: 'sales',
    },
    {
      label: 'kpi.receivables',
      value: money(k['receivables']),
      sub: Number(k['overdue']) > 0 ? t('kpi.overdue', { v: money(k['overdue']) }) : undefined,
      page: 'sales',
      warn: Number(k['overdue']) > 0,
    },
    {
      label: 'kpi.payables',
      value: money(k['payables']),
      sub:
        Number(k['payables_week']) > 0
          ? t('kpi.week', { v: money(k['payables_week']) })
          : undefined,
      page: 'purchasing',
    },
    {
      label: 'kpi.openPos',
      value: money(k['open_pos_value']),
      sub: t('kpi.count', { n: k['open_pos'] }),
      page: 'purchasing',
    },
    { label: 'kpi.stock', value: money(k['stock_value']), page: 'inventory' },
  ];
  return (
    <section>
      <h2 className="mb-2.5 text-[13px] text-muted">
        {t('kpi.title')} <span className="text-subtle">({k['currency']})</span>
      </h2>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
        {tiles.map((x) => (
          <button
            key={x.label}
            type="button"
            onClick={() => onOpen(x.page)}
            className="flex flex-col items-start gap-0.5 rounded-lg border border-line bg-panel p-3 text-start transition-colors hover:bg-hover"
          >
            <span className="text-xs text-muted">{t(x.label)}</span>
            <span className="text-lg font-semibold tabular-nums">{x.value}</span>
            {x.sub && (
              <span className={`text-xs ${x.warn ? 'text-danger' : 'text-subtle'}`}>{x.sub}</span>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}
