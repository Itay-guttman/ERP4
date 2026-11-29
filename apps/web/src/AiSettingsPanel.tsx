import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api.ts';
import { button, input } from './ui.tsx';

/** Where to get a key, per provider, and what to paste (the simplest path). */
const GUIDES: Record<string, { url: string; model: string; base?: string }> = {
  anthropic: { url: 'https://console.anthropic.com/settings/keys', model: 'claude-opus-5-5' },
  openai: { url: 'https://platform.openai.com/api-keys', model: 'gpt-5' },
  gemini: { url: 'https://aistudio.google.com/apikey', model: 'gemini-2.5-pro' },
  azure_openai: {
    url: 'https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub/~/OpenAI',
    model: '',
    base: 'https://<resource>.openai.azure.com/openai/deployments/<deployment>',
  },
  openai_compatible: { url: '', model: 'llama-3.3-70b', base: 'https://your-server/v1' },
};

function ProviderGuide({ kind }: { kind: string }) {
  const { t } = useTranslation();
  const g = GUIDES[kind];
  if (!g) return null;
  return (
    <div className="grid gap-1.5 rounded-lg border border-line bg-hover/40 p-3 text-[12px]">
      <div className="font-medium">{t('aip.howTo')}</div>
      <ol className="list-decimal space-y-1 ps-5 text-muted">
        <li>
          {t(`aip.guide.${kind}` as 'aip.guide.anthropic')}{' '}
          {g.url && (
            <a
              href={g.url}
              target="_blank"
              rel="noreferrer"
              className="text-brand underline"
              dir="ltr"
            >
              {new URL(g.url).host}
            </a>
          )}
        </li>
        {g.base && (
          <li>
            {t('aip.guideBase')}{' '}
            <code dir="ltr" className="font-mono">
              {g.base}
            </code>
          </li>
        )}
        {g.model && (
          <li>
            {t('aip.guideModel')}{' '}
            <code dir="ltr" className="font-mono">
              {g.model}
            </code>
          </li>
        )}
        <li>{t('aip.guideSave')}</li>
      </ol>
    </div>
  );
}

/** Settings → AI: bring your own provider (key sealed on the server) and the usage meter. */
export function AiSettingsPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ['ai-settings'], queryFn: () => api.aiSettings() });
  const [kind, setKind] = useState('anthropic');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    const p = s.data?.provider;
    if (p) {
      setKind(p.kind);
      setModel(p.model);
      setBaseUrl(p.baseUrl ?? '');
    }
  }, [s.data?.provider]);
  if (!s.data)
    return <div className="text-[13px] text-muted">{s.error ? String(s.error) : '…'}</div>;
  const d = s.data;
  const needsUrl = kind === 'azure_openai' || kind === 'openai_compatible';
  const pct = d.usage.allowance ? Math.min(100, (d.usage.credits / d.usage.allowance) * 100) : 0;
  return (
    <div className="flex max-w-xl flex-col gap-5 text-[13px]">
      <p className="text-muted">{t('aip.desc')}</p>
      <div className="rounded-lg border border-line p-4">
        <div className="mb-1 font-medium">{t('aip.usage')}</div>
        <div className="text-muted">
          {t('aip.usageLine', { calls: d.usage.calls, tokens: d.usage.tokens.toLocaleString() })}
        </div>
        {!d.provider?.hasKey && d.platformAvailable && (
          <div className="mt-2">
            <div className="h-1.5 overflow-hidden rounded bg-hover">
              <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
            <div className="mt-1 text-xs text-muted">
              {t('aip.credits', { used: d.usage.credits, allowance: d.usage.allowance })}
            </div>
          </div>
        )}
        {!d.provider?.hasKey && !d.platformAvailable && (
          <div className="mt-2 text-xs text-muted">{t('aip.noPlatform')}</div>
        )}
      </div>
      <form
        className="flex flex-col gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setMsg(null);
          try {
            await api.saveAiSettings({
              kind,
              model,
              baseUrl: needsUrl ? baseUrl : null,
              ...(apiKey ? { apiKey } : {}),
            });
            setApiKey('');
            setMsg(t('aip.saved'));
            void qc.invalidateQueries({ queryKey: ['ai-settings'] });
          } catch (err) {
            setMsg((err as Error).message);
          }
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">{t('aip.provider')}</span>
          <select className={input} value={kind} onChange={(e) => setKind(e.target.value)}>
            {d.kinds.map((k) => (
              <option key={k} value={k}>
                {t(`aip.kind.${k}` as 'aip.kind.anthropic')}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">{t('aip.model')}</span>
          <input
            dir="ltr"
            className={input}
            value={model}
            placeholder={d.defaultModels[kind] || ''}
            onChange={(e) => setModel(e.target.value)}
          />
        </label>
        {needsUrl && (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted">{t('aip.baseUrl')}</span>
            <input
              dir="ltr"
              className={input}
              value={baseUrl}
              placeholder="https://"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">
            {t('aip.key')} {d.provider?.hasKey ? `(${t('aip.keySet')})` : ''}
          </span>
          <input
            dir="ltr"
            type="password"
            autoComplete="off"
            className={input}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </label>
        <ProviderGuide kind={kind} />
        <div className="flex items-center gap-3">
          <button type="submit" className={button}>
            {t('aip.save')}
          </button>
          <button
            type="button"
            className="h-8 rounded-md border border-line px-3 text-[13px] hover:bg-hover"
            onClick={async () => {
              setMsg('…');
              try {
                const r = await api.testAi({
                  kind,
                  model,
                  baseUrl: needsUrl ? baseUrl : null,
                  apiKey,
                });
                setMsg(t('aip.testOk', { model: r.model, ms: r.ms }));
              } catch (err) {
                setMsg((err as Error).message);
              }
            }}
          >
            {t('aip.test')}
          </button>
          {d.provider && (
            <button
              type="button"
              className="text-xs text-muted underline"
              onClick={async () => {
                await api.removeAiSettings();
                setApiKey('');
                void qc.invalidateQueries({ queryKey: ['ai-settings'] });
              }}
            >
              {t('aip.remove')}
            </button>
          )}
          {msg && <span className="text-xs text-muted">{msg}</span>}
        </div>
        <p className="text-xs text-muted">{t('aip.sealed')}</p>
      </form>
    </div>
  );
}
