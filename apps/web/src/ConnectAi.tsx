import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { call } from './finance.ts';
import { useTranslation } from 'react-i18next';
import { Check, Copy, TriangleAlert } from 'lucide-react';

/**
 * ERP4 headless: work in ERP4 from Claude, ChatGPT, Codex or Cursor. They connect to /mcp with
 * the URL alone; ERP4 asks the person to log in and approve (OAuth), and every action goes
 * through the same rules, audit and approval queue as the app.
 */

function CopyLine({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-md border border-line bg-ink px-2.5 py-1.5">
      <code dir="ltr" className="min-w-0 flex-1 truncate font-mono text-[12px]">
        {text}
      </code>
      <button
        type="button"
        aria-label="copy"
        className="text-muted hover:text-fg"
        onClick={() => {
          void navigator.clipboard?.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }}
      >
        {done ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </div>
  );
}

export function ConnectAi() {
  const { t } = useTranslation();
  const url = `${window.location.origin}/mcp`;
  const local = /localhost|127\.0\.0\.1/.test(window.location.hostname);
  const clients: { name: string; steps: string; lines: string[] }[] = [
    { name: 'Claude (claude.ai, Desktop)', steps: t('ai.connect.claude'), lines: [url] },
    { name: 'ChatGPT', steps: t('ai.connect.chatgpt'), lines: [url] },
    {
      name: 'Claude Code',
      steps: t('ai.connect.claudeCode'),
      lines: [`claude mcp add --transport http erp4 ${url}`],
    },
    {
      name: 'Codex',
      steps: t('ai.connect.codex'),
      lines: [`codex mcp add erp4 --url ${url}`, 'codex mcp login erp4'],
    },
    {
      name: 'Cursor',
      steps: t('ai.connect.cursor'),
      lines: [JSON.stringify({ mcpServers: { erp4: { url } } })],
    },
  ];
  return (
    <section className="grid gap-4 rounded-xl border border-line bg-panel p-5 text-[13px]">
      <div>
        <h2 className="text-[15px] font-semibold">{t('ai.connect.title')}</h2>
        <p className="text-muted">{t('ai.connect.desc')}</p>
      </div>
      <div className="grid gap-1">
        <span className="text-[12px] text-muted">{t('ai.connect.url')}</span>
        <CopyLine text={url} />
      </div>
      {local && (
        <div className="flex gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-[12px]">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-amber-500" />
          <span>{t('ai.connect.local')}</span>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {clients.map((c) => (
          <div key={c.name} className="grid gap-2 rounded-lg border border-line p-3">
            <div className="font-medium">{c.name}</div>
            <div className="text-[12px] text-muted">{c.steps}</div>
            {c.lines.map((l) => (
              <CopyLine key={l} text={l} />
            ))}
          </div>
        ))}
      </div>
      <Connected />
      <p className="text-[12px] text-subtle">{t('ai.connect.rules')}</p>
    </section>
  );
}

/** The person's connected AI apps; disconnecting ends every token of that connection. */
function Connected() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const grants = useQuery({
    queryKey: ['oauth-grants'],
    queryFn: () =>
      call<
        {
          id: string;
          client_name: string;
          redirect_host: string;
          can_write: boolean;
          write_mode: string;
          created_at: string;
          last_used_at: string | null;
        }[]
      >('/v1/oauth/grants'),
  });
  if (!grants.data?.length) return null;
  return (
    <div className="grid gap-1.5">
      <div className="text-[12px] font-medium text-muted">{t('ai.connect.connected')}</div>
      {grants.data.map((g) => (
        <div key={g.id} className="flex items-center gap-3 rounded-md border border-line px-3 py-2">
          <span className="font-medium">{g.client_name}</span>
          <span dir="ltr" className="text-[11px] text-subtle">
            {g.redirect_host}
          </span>
          <span className="text-[11px] text-muted">
            {!g.can_write
              ? t('ai.connect.read')
              : g.write_mode === 'approval'
                ? t('ai.connect.approval')
                : t('ai.connect.direct')}
          </span>
          <span className="ms-auto text-[11px] text-subtle">
            {(g.last_used_at ?? g.created_at).slice(0, 10)}
          </span>
          <button
            type="button"
            className="rounded border border-line px-2 py-0.5 text-[12px] hover:bg-hover"
            onClick={() =>
              void call(`/v1/oauth/grants/${g.id}/revoke`, { method: 'POST' }).then(() =>
                qc.invalidateQueries({ queryKey: ['oauth-grants'] }),
              )
            }
          >
            {t('ai.connect.disconnect')}
          </button>
        </div>
      ))}
    </div>
  );
}
