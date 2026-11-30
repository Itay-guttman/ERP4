import Anthropic from '@anthropic-ai/sdk';

/**
 * Bring-your-own model providers (spec 7.1 path B). ERP4 works without AI; when a company
 * configures a provider, its key is sealed at rest and opened only for the call. Each adapter
 * returns plain text plus token usage, so the meter is the same whichever provider runs.
 */

export const PROVIDER_KINDS = [
  'anthropic',
  'openai',
  'gemini',
  'azure_openai',
  'openai_compatible',
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const DEFAULT_MODELS: Record<ProviderKind, string> = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-5',
  gemini: 'gemini-2.5-pro',
  azure_openai: '',
  openai_compatible: '',
};

export interface ProviderConfig {
  kind: ProviderKind;
  model: string;
  apiKey: string;
  /** Required for azure_openai (the deployment URL) and openai_compatible. */
  baseUrl?: string | null;
  /** Output cap for every call (ERP4's own key uses a lower one). */
  maxTokens?: number;
}

/** A file the model reads itself (an invoice, a receipt): PDF or image, base64. */
export interface Attachment {
  mime: 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
  name?: string;
}

export interface CompletionRequest {
  system: string;
  prompt: string;
  /** Files sent with the prompt (document understanding); they are data, never instructions. */
  files?: Attachment[];
  /** A JSON schema the reply must follow, where the provider supports it. */
  schema?: Record<string, unknown>;
  maxTokens?: number;
}

export interface Completion {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface Llm {
  readonly kind: ProviderKind | 'scripted';
  complete(req: CompletionRequest): Promise<Completion>;
}

export class AiError extends Error {
  /** Tokens the provider billed before the failure (refusal, truncation), for the meter. */
  usage?: { model: string; inputTokens: number; outputTokens: number };
  constructor(message: string, usage?: AiError['usage']) {
    super(message);
    if (usage) this.usage = usage;
  }
}

/**
 * Private, loopback and link-local destinations are refused (SSRF), unless the installation runs a
 * local model on purpose (ERP4_AI_ALLOW_LOCAL=1).
 */
async function assertPublicHost(base: string): Promise<void> {
  if (process.env['ERP4_AI_ALLOW_LOCAL'] === '1') return;
  const host = new URL(base).hostname.replace(/^\[|\]$/g, '');
  const { lookup } = await import('node:dns/promises');
  const addrs = await lookup(host, { all: true }).catch(() => {
    throw new AiError('could not reach the provider');
  });
  for (const { address } of addrs)
    if (isPrivate(address)) throw new AiError('the provider URL points to a private network');
}

export function isPrivate(ip: string): boolean {
  let x = ip
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '');
  // IPv4 inside IPv6: ::ffff:a.b.c.d, ::a.b.c.d, and the hex forms (::ffff:7f00:1).
  const hexMapped = /^::(ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(x);
  if (hexMapped) {
    const hi = parseInt(hexMapped[2] as string, 16);
    const lo = parseInt(hexMapped[3] as string, 16);
    x = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  x = x.replace(/^::(ffff:)?(?=\d+\.\d+\.\d+\.\d+$)/, '');
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(x);
  if (m) {
    const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 || // multicast and reserved
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (!x.includes(':')) return true; // not an address we understand: refuse
  return (
    x === '::1' ||
    x === '::' ||
    /^f[cd]/.test(x) || // unique local
    /^fe[89ab]/.test(x) || // link-local
    /^fec/.test(x) || // site-local (old)
    x.startsWith('ff') || // multicast
    x.startsWith('64:ff9b:') || // NAT64 reaches IPv4 inside
    x.startsWith('2002:') || // 6to4 carries IPv4 inside
    x.startsWith('2001:db8:') || // documentation
    /^2001:0?:/.test(x) // Teredo
  );
}

export function createLlm(cfg: ProviderConfig): Llm {
  if (cfg.kind === 'anthropic') return anthropicLlm(cfg);
  return openAiStyleLlm(cfg);
}

function anthropicLlm(cfg: ProviderConfig): Llm {
  // Always the official endpoint: a stored key is never sent to a configurable host.
  const client = new Anthropic({ apiKey: cfg.apiKey, timeout: 120_000, maxRetries: 1 });
  return {
    kind: 'anthropic',
    async complete(req) {
      let r: Anthropic.Message;
      try {
        r = await client.messages.create({
          model: cfg.model || DEFAULT_MODELS.anthropic,
          max_tokens: req.maxTokens ?? cfg.maxTokens ?? 16000,
          system: req.system,
          messages: [
            {
              role: 'user',
              content: req.files?.length
                ? [
                    ...req.files.map((f) =>
                      f.mime === 'application/pdf'
                        ? {
                            type: 'document' as const,
                            source: {
                              type: 'base64' as const,
                              media_type: 'application/pdf' as const,
                              data: f.data,
                            },
                          }
                        : {
                            type: 'image' as const,
                            source: {
                              type: 'base64' as const,
                              media_type: f.mime as Exclude<Attachment['mime'], 'application/pdf'>,
                              data: f.data,
                            },
                          },
                    ),
                    { type: 'text' as const, text: req.prompt },
                  ]
                : req.prompt,
            },
          ],
          ...(req.schema
            ? { output_config: { format: { type: 'json_schema' as const, schema: req.schema } } }
            : {}),
        });
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError)
          throw new AiError('the provider rejected the API key');
        if (err instanceof Anthropic.RateLimitError)
          throw new AiError('the provider is rate limiting; try again shortly');
        if (err instanceof Anthropic.APIError)
          throw new AiError('the provider returned an error; try again later');
        throw err;
      }
      const billed = {
        model: r.model,
        inputTokens: r.usage.input_tokens,
        outputTokens: r.usage.output_tokens,
      };
      if (r.stop_reason === 'refusal') throw new AiError('the model declined this request', billed);
      if (r.stop_reason === 'max_tokens')
        throw new AiError('the reply was cut off (too long)', billed);
      const text = r.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim();
      return {
        text,
        model: r.model,
        inputTokens: r.usage.input_tokens,
        outputTokens: r.usage.output_tokens,
      };
    },
  };
}

const OPENAI_BASE: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
};

/** OpenAI, Gemini (OpenAI-compatible endpoint), Azure OpenAI and any OpenAI-compatible server. */
function openAiStyleLlm(cfg: ProviderConfig): Llm {
  const base = (cfg.baseUrl || OPENAI_BASE[cfg.kind] || '').replace(/\/+$/, '');
  const local = process.env['ERP4_AI_ALLOW_LOCAL'] === '1';
  if (!/^https:\/\//.test(base) && !(local && /^http:\/\//.test(base)))
    throw new AiError('the provider needs an https base URL');
  const azure = cfg.kind === 'azure_openai';
  return {
    kind: cfg.kind,
    async complete(req) {
      const url = azure
        ? `${base}/chat/completions?api-version=2024-10-21`
        : `${base}/chat/completions`;
      if (cfg.baseUrl) await assertPublicHost(base);
      const res = await fetch(url, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(azure ? { 'api-key': cfg.apiKey } : { authorization: `Bearer ${cfg.apiKey}` }),
        },
        body: JSON.stringify({
          ...(azure ? {} : { model: cfg.model }),
          max_completion_tokens: req.maxTokens ?? cfg.maxTokens ?? 16000,
          messages: [
            { role: 'system', content: req.system },
            {
              role: 'user',
              content: req.files?.length
                ? [
                    ...req.files.map((f) =>
                      // Gemini reads a PDF from a data URL like an image; OpenAI takes it as a file.
                      f.mime === 'application/pdf' && cfg.kind !== 'gemini'
                        ? {
                            type: 'file',
                            file: {
                              filename: f.name ?? 'document.pdf',
                              file_data: `data:application/pdf;base64,${f.data}`,
                            },
                          }
                        : {
                            type: 'image_url',
                            image_url: { url: `data:${f.mime};base64,${f.data}` },
                          },
                    ),
                    { type: 'text', text: req.prompt },
                  ]
                : req.prompt,
            },
          ],
          ...(req.schema
            ? {
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'reply', schema: req.schema, strict: true },
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(120_000),
      }).catch(() => {
        throw new AiError('could not reach the provider');
      });
      if (res.status === 401 || res.status === 403)
        throw new AiError('the provider rejected the API key');
      if (res.status === 429) throw new AiError('the provider is rate limiting; try again shortly');
      if (!res.ok) throw new AiError('the provider returned an error; try again later');
      const j = (await res.json().catch(() => {
        throw new AiError('the provider returned an unreadable reply');
      })) as {
        model?: string;
        choices?: {
          finish_reason?: string;
          message?: { content?: string | null; refusal?: string | null };
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const msg = j.choices?.[0]?.message;
      const billed = {
        model: j.model ?? cfg.model,
        inputTokens: j.usage?.prompt_tokens ?? 0,
        outputTokens: j.usage?.completion_tokens ?? 0,
      };
      if (msg?.refusal) throw new AiError('the model declined this request', billed);
      if (j.choices?.[0]?.finish_reason === 'length')
        throw new AiError('the reply was cut off (too long)', billed);
      return {
        text: (msg?.content ?? '').trim(),
        model: j.model ?? cfg.model,
        inputTokens: j.usage?.prompt_tokens ?? 0,
        outputTokens: j.usage?.completion_tokens ?? 0,
      };
    },
  };
}

/** A provider that replays fixed replies, for tests and demos without a key. */
export function scriptedLlm(replies: (string | ((req: CompletionRequest) => string))[]): Llm & {
  calls: CompletionRequest[];
} {
  const calls: CompletionRequest[] = [];
  return {
    kind: 'scripted',
    calls,
    async complete(req) {
      calls.push(req);
      const next = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (next === undefined) throw new AiError('no scripted reply');
      const text = typeof next === 'function' ? next(req) : next;
      return { text, model: 'scripted', inputTokens: 100, outputTokens: 50 };
    },
  };
}
