import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ExternalLink } from 'lucide-react';
import { command, read } from './finance.ts';
import { EnginiPanel } from './EnginiPanel.tsx';
import { ConnectAi } from './ConnectAi.tsx';

/**
 * Connections. Integrations with other systems and automations run only through Engini
 * (engini.ai): ERP4 has no integration or automation engine of its own. AI assistants (Claude
 * Code, Codex, Cursor) connect over MCP to work with ERP4 itself.
 */

/** Engini's site and sign-up (free plan). */
export const ENGINI_SITE = 'https://engini.ai';
export const ENGINI_SIGNUP = 'https://app.engini.io';

interface Hook {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  delivered: number;
  pending: number;
  failed: number;
}

/** The webhooks behind this company's Engini automations: deliveries, and pause or resume. */
function EnginiDeliveries() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const hooks = useQuery({ queryKey: ['hooks'], queryFn: () => read<Hook[]>('/v1/intg/webhooks') });
  if (!hooks.data?.length) return null;
  return (
    <section className="flex flex-col gap-2 rounded-xl border border-line bg-panel p-4 text-[13px]">
      <div className="font-medium">{t('intg.hooks')}</div>
      {hooks.data.map((h) => (
        <div
          key={h.id}
          className="flex flex-wrap items-center gap-2 rounded-md border border-line px-3 py-2 text-xs"
        >
          <span className="font-medium">{h.name}</span>
          <bdi dir="ltr" className="text-muted">
            {h.url}
          </bdi>
          <span className="ms-auto text-subtle">
            {t('intg.counts', { d: h.delivered, p: h.pending, f: h.failed })}
          </span>
          <button
            type="button"
            className="rounded border border-line px-2 py-0.5 hover:bg-hover"
            onClick={() =>
              void command('intg.setWebhookEnabled', { id: h.id, enabled: !h.enabled }).then(() =>
                qc.invalidateQueries({ queryKey: ['hooks'] }),
              )
            }
          >
            {h.enabled ? t('intg.pause') : t('intg.resume')}
          </button>
        </div>
      ))}
      <p className="text-xs text-subtle">{t('intg.hooksHint')}</p>
    </section>
  );
}

const origin = () => window.location.origin.replace(':5173', ':3000');

export function IntegrationsPage() {
  const { t } = useTranslation();
  const mcp = JSON.stringify(
    { mcpServers: { erp4: { type: 'http', url: `${origin()}/mcp` } } },
    null,
    2,
  );
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 px-8 py-7">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{t('intg.title')}</h1>
        <p className="text-[13px] text-muted">{t('intg.desc')}</p>
      </div>
      <section className="flex flex-col gap-2 rounded-xl border border-brand/40 bg-brand/5 p-4 text-[13px]">
        <div className="font-medium">{t('intg.engini.title')}</div>
        <div className="text-muted">{t('intg.engini.desc')}</div>
        <div className="flex flex-wrap gap-3">
          <a
            href={ENGINI_SIGNUP}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md bg-brand px-3 py-1.5 text-white"
          >
            {t('intg.engini.signup')} <ExternalLink size={13} />
          </a>
          <a
            href={ENGINI_SITE}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-brand underline"
          >
            engini.ai <ExternalLink size={13} />
          </a>
        </div>
      </section>
      <EnginiPanel />
      <EnginiDeliveries />
      <ConnectAi />
      <section className="flex flex-col gap-2 rounded-xl border border-line bg-panel p-4 text-[13px]">
        <div className="font-medium">{t('conn.mcp')}</div>
        <div className="text-muted">{t('conn.mcp.desc')}</div>
        <pre dir="ltr" className="overflow-x-auto rounded-md bg-ink p-3 text-xs">
          {mcp}
        </pre>
      </section>
    </div>
  );
}
