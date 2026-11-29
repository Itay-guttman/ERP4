import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Check, X } from 'lucide-react';
import type { AiPlanResult } from './api.ts';
import { loadIdentity } from './api.ts';
import { call, command } from './finance.ts';
import { TurnCard, type Turn } from './Home.tsx';
import { useAssistantContext } from './assistant-context.ts';
import { button } from './ui.tsx';

/**
 * The crystal ball: on every screen (the home page has its own), a floating orb that opens the
 * assistant. Ask about the data, change records (you confirm each change; it runs as you, through
 * the same rules), or change the system (owners: a Studio plan you approve).
 */

type Action = { kind: 'action'; command: string; input: Record<string, unknown>; summary: string };
type Result = AiPlanResult | Action;
interface ATurn extends Omit<Turn, 'result'> {
  result?: Result;
  ran?: 'ok' | string;
}

export function CrystalBall({ onSettings }: { onSettings: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ctx = useAssistantContext();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<ATurn[]>([]);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ behavior: 'smooth' }), [turns, open]);

  const send = async (msg: string) => {
    const last = turns.at(-1);
    const prompt =
      last?.result?.kind === 'clarify'
        ? `${last.prompt}\n\nQuestions: ${last.result.questions.join(' | ')}\nAnswer: ${msg}`.slice(
            -4000,
          )
        : msg.slice(0, 4000);
    setTurns((ts) => [...ts, { text: msg, prompt }]);
    setText('');
    setBusy(true);
    try {
      const id = await loadIdentity();
      // Only plain values of the selected record travel (no nested data).
      const record = ctx.record
        ? Object.fromEntries(
            Object.entries(ctx.record)
              .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
              .slice(0, 40),
          )
        : undefined;
      const result = await call<Result>('/v1/ai/assist', {
        method: 'POST',
        body: JSON.stringify({
          companyId: id.companyId,
          prompt,
          ...(ctx.screen ? { screen: ctx.screen } : {}),
          ...(record ? { record } : {}),
        }),
      });
      setTurns((ts) => ts.map((x, i) => (i === ts.length - 1 ? { ...x, result } : x)));
    } catch (err) {
      const e = err as Error;
      setTurns((ts) =>
        ts.map((x, i) =>
          i === ts.length - 1
            ? {
                ...x,
                error: e.message,
                outOfCredits: /credits .*used up/i.test(e.message),
                needsSetup: /no AI provider|ai_unavailable/i.test(e.message),
              }
            : x,
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const run = async (i: number, a: Action) => {
    try {
      await command(a.command, a.input);
      setTurns((ts) => ts.map((x, j) => (j === i ? { ...x, ran: 'ok' } : x)));
      void qc.invalidateQueries({ queryKey: ['entity'] });
    } catch (e) {
      setTurns((ts) => ts.map((x, j) => (j === i ? { ...x, ran: (e as Error).message } : x)));
    }
  };

  return (
    <>
      {open && (
        <div className="fixed bottom-24 end-6 z-30 flex h-[min(600px,calc(100vh-140px))] w-[min(420px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl">
          <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
            <div className="orb relative h-6 w-6 shrink-0" style={{ animationDuration: '6s' }} />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold">{t('orb.title')}</div>
              <div className="truncate text-[11px] text-muted">
                {ctx.screenLabel ? t('orb.on', { screen: ctx.screenLabel }) : t('orb.anywhere')}
              </div>
            </div>
            <button
              type="button"
              aria-label={t('mod.cancel')}
              className="rounded p-1 text-muted hover:bg-hover hover:text-fg"
              onClick={() => setOpen(false)}
            >
              <X size={15} />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
            {turns.length === 0 && (
              <div className="grid gap-2 pt-2 text-[13px]">
                <div className="text-muted">{t('orb.hello')}</div>
                {(['orb.ex1', 'orb.ex2', 'orb.ex3'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    className="rounded-lg border border-line px-3 py-2 text-start hover:bg-hover"
                    onClick={() => setText(t(k))}
                  >
                    {t(k)}
                  </button>
                ))}
              </div>
            )}
            {turns.map((turn, i) => {
              const r = turn.result;
              if (r?.kind === 'action')
                return (
                  <div key={i} className="rounded-lg border border-line p-3 text-[13px]">
                    <div className="mb-3 rounded-md bg-hover p-2.5 whitespace-pre-wrap">
                      {turn.text}
                    </div>
                    <div className="mb-2 font-medium">{r.summary}</div>
                    <code
                      dir="ltr"
                      className="mb-3 block rounded bg-ink p-2 font-mono text-[11px] text-muted"
                    >
                      {r.command} {JSON.stringify(r.input)}
                    </code>
                    {turn.ran === 'ok' ? (
                      <div className="flex items-center gap-1 text-success">
                        <Check size={14} /> {t('orb.done')}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button type="button" className={button} onClick={() => void run(i, r)}>
                          {t('orb.confirm')}
                        </button>
                        {turn.ran && <span className="text-[12px] text-danger">{turn.ran}</span>}
                      </div>
                    )}
                  </div>
                );
              return (
                <TurnCard
                  key={i}
                  turn={turn as Turn}
                  pending={busy && i === turns.length - 1}
                  onSettings={onSettings}
                />
              );
            })}
            <div ref={end} />
          </div>
          <form
            className="flex items-end gap-2 border-t border-line p-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim() && !busy) void send(text.trim());
            }}
          >
            <textarea
              autoFocus
              rows={2}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && text.trim() && !busy) {
                  e.preventDefault();
                  void send(text.trim());
                }
              }}
              placeholder={t('orb.placeholder')}
              className="min-h-[40px] flex-1 resize-none bg-transparent text-[13px] outline-none placeholder:text-subtle"
            />
            <button
              type="submit"
              aria-label={t('home.send')}
              className="grid h-8 w-8 place-items-center rounded-lg bg-primary text-primary-fg disabled:opacity-30"
              disabled={!text.trim() || busy}
            >
              <ArrowUp size={15} />
            </button>
          </form>
        </div>
      )}
      <button
        type="button"
        aria-label={t('orb.title')}
        title={t('orb.title')}
        onClick={() => setOpen((v) => !v)}
        className="orb fixed bottom-6 end-6 z-30 h-14 w-14 transition-[filter] hover:brightness-110"
      />
    </>
  );
}
