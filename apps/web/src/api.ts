/** Thin client for the ERP4 REST API. Identity comes from the login session (auth.ts). */
import i18n, { applyLocale, savedLocale } from './i18n.ts';

export interface Identity {
  userId: string;
  companyIds: string[];
  companyId: string;
  /** The person's saved language (null in dev identity). */
  locale?: 'he' | 'en' | null;
}

export interface FieldMeta {
  key: string;
  type: string;
  label_he: string;
  label_en: string;
  required: boolean;
  system: boolean;
  options: { choices?: { key: string; he: string; en: string; color?: string }[] };
}

export interface EntityMeta {
  key: string;
  label_he: string;
  label_en: string;
  storage: string;
  fields: FieldMeta[];
}

export interface FormMeta {
  key: string;
  label_he: string;
  label_en: string;
  entity: string;
  parent_form: string | null;
}

export interface AiSettings {
  provider: { kind: string; model: string; baseUrl: string | null; hasKey: boolean } | null;
  platformAvailable: boolean;
  kinds: string[];
  defaultModels: Record<string, string>;
  usage: { credits: number; calls: number; tokens: number; allowance: number };
}

export interface PlanOp {
  op: string;
  entity?: string;
  parent?: string;
  form?: string;
  label?: { he: string; en: string };
  field?: { key: string; type: string; label: { he: string; en: string } } | string;
  fields?: { key: string; type: string; label: { he: string; en: string }; required?: boolean }[];
}

export type AiPlanResult =
  | {
      kind: 'plan';
      plan: { title: string; operations: PlanOp[] };
      attempts: number;
      changeset: {
        id: string | null;
        status: 'validated' | 'rejected';
        planHash: string | null;
        issues: { message: string }[];
      };
    }
  | {
      kind: 'answer';
      text: string;
      query: string;
      rows: Record<string, unknown>[] | unknown;
      truncated: boolean;
    }
  | { kind: 'clarify'; questions: string[] }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'rejected'; issues: string[] };

export type Row = Record<string, unknown> & { id: string };

let identity: Identity | null = null;

/** Who is logged in (the session cookie; on a developer machine, the demo owner). */
export async function loadIdentity(): Promise<Identity> {
  if (identity) return identity;
  const r = await fetch('/v1/auth/me');
  if (r.status === 401) throw new Error('login');
  if (!r.ok) throw new Error('no-identity');
  identity = (await r.json()) as Identity;
  // One language for the person: a choice made in this browser is saved as theirs; with none here,
  // the app shows the language saved for them.
  const saved = savedLocale();
  if (identity.locale) {
    if (saved === null && identity.locale !== i18n.language) applyLocale(identity.locale, false);
    else if (saved !== null && saved !== identity.locale) applyLocale(saved, true);
  }
  // The company picked in the switcher, while the person still belongs to it.
  try {
    const chosen = localStorage.getItem('erp4.company');
    if (chosen && identity.companyIds.includes(chosen)) identity.companyId = chosen;
  } catch {
    // Storage blocked: the first company opens.
  }
  return identity;
}

/** Opens another company (the switcher); the page reloads so every screen reads it fresh. */
export function switchCompany(id: string): void {
  rememberCompany(id); // when the browser blocks storage, only this page view switches
  if (identity) identity.companyId = id;
  window.location.reload();
}

/** Keeps the chosen company for the next page load; false when the browser blocks storage. */
export function rememberCompany(id: string): boolean {
  try {
    localStorage.setItem('erp4.company', id);
    return localStorage.getItem('erp4.company') === id;
  } catch {
    return false;
  }
}

/** After login or logout: ask again. */
export function resetIdentity(): void {
  identity = null;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const id = await loadIdentity();
  const r = await fetch(path, {
    ...init,
    headers: {
      // Fastify rejects an empty body that claims to be JSON, so only declare it with a body.
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      'x-erp4-user': id.userId,
      'x-erp4-companies': id.companyIds.join(','),
      ...(init.headers ?? {}),
    },
  });
  const body = (await r.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!r.ok)
    throw Object.assign(new Error(body.message ?? body.error ?? r.statusText), {
      body,
      status: r.status,
    });
  return body;
}

const key = (): string => crypto.randomUUID();

export const api = {
  entities: () => call<{ entities: EntityMeta[] }>('/v1/meta/entities').then((r) => r.entities),
  forms: () => call<{ forms: FormMeta[] }>('/v1/meta/forms').then((r) => r.forms),
  rows: (entity: string, parentId?: string) =>
    call<{ rows: Row[] }>(`/v1/data/${entity}${parentId ? `?parentId=${parentId}` : ''}`).then(
      (r) => r.rows,
    ),
  createRow: async (entity: string, values: Record<string, unknown>) => {
    const id = await loadIdentity();
    return call<{ result: Row }>(`/v1/data/${entity}`, {
      method: 'POST',
      headers: { 'idempotency-key': key() },
      body: JSON.stringify({ companyId: id.companyId, values }),
    });
  },
  updateRow: (entity: string, rowId: string, values: Record<string, unknown>) =>
    call<{ result: Row }>(`/v1/data/${entity}/${rowId}`, {
      method: 'PATCH',
      headers: { 'idempotency-key': key() },
      body: JSON.stringify({ values }),
    }),
  aiSettings: async () => {
    const id = await loadIdentity();
    return call<AiSettings>(`/v1/ai/settings?companyId=${id.companyId}`);
  },
  saveAiSettings: async (x: {
    kind: string;
    model: string;
    baseUrl: string | null;
    apiKey?: string;
  }) => {
    const id = await loadIdentity();
    return call<{ ok: true }>('/v1/ai/settings', {
      method: 'PUT',
      body: JSON.stringify({ companyId: id.companyId, ...x }),
    });
  },
  removeAiSettings: async () => {
    const id = await loadIdentity();
    return call<{ ok: true }>(`/v1/ai/settings?companyId=${id.companyId}`, { method: 'DELETE' });
  },
  /** Prompt to plan: a validated changeset proposal, a question, or a refusal. Nothing is applied. */
  /** One tiny call through the company's provider ("Test connection"). */
  testAi: async (form?: {
    kind: string;
    model: string;
    baseUrl: string | null;
    apiKey: string;
  }) => {
    const id = await loadIdentity();
    return call<{ ok: true; model: string; ms: number }>('/v1/ai/test', {
      method: 'POST',
      body: JSON.stringify({ companyId: id.companyId, ...(form?.apiKey ? form : {}) }),
    });
  },
  aiPlan: async (prompt: string) => {
    const id = await loadIdentity();
    return call<AiPlanResult>('/v1/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ companyId: id.companyId, prompt }),
    });
  },
  /** After the user approves a proposed changeset: dry-run, approve (bound to the hash), apply. */
  applyChangeset: async (
    id: string,
    planHash: string,
    alreadyApproved = false,
  ): Promise<{ ok: true } | { ok: false; issues: string[]; approved: boolean }> => {
    let approved = alreadyApproved;
    try {
      if (!approved) {
        const dry = await call<{ ok: boolean; error?: string }>(`/v1/changesets/${id}/dry-run`, {
          method: 'POST',
        });
        if (!dry.ok) return { ok: false, issues: [dry.error ?? 'dry-run failed'], approved };
        await call(`/v1/changesets/${id}/approve`, {
          method: 'POST',
          body: JSON.stringify({ planHash }),
        });
        approved = true;
      }
      await call(`/v1/changesets/${id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ planHash }),
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, issues: [(err as Error).message], approved };
    }
  },
  /** Click-to-build: propose, dry-run, approve and apply one plan (spec 5.5, 5.6). */
  buildByClick: async (
    title: string,
    plan: unknown,
  ): Promise<{ ok: true } | { ok: false; issues: string[] }> => {
    try {
      const p = await call<{
        id: string;
        planHash: string;
        status: string;
        issues: { message: string }[];
      }>('/v1/changesets', {
        method: 'POST',
        body: JSON.stringify({ title, source: 'click', plan }),
      });
      const dry = await call<{ ok: boolean; error?: string }>(`/v1/changesets/${p.id}/dry-run`, {
        method: 'POST',
      });
      if (!dry.ok) return { ok: false, issues: [dry.error ?? 'dry-run failed'] };
      await call(`/v1/changesets/${p.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ planHash: p.planHash }),
      });
      await call(`/v1/changesets/${p.id}/apply`, {
        method: 'POST',
        body: JSON.stringify({ planHash: p.planHash }),
      });
      return { ok: true };
    } catch (err) {
      const body = (err as { body?: { issues?: { message: string }[]; message?: string } }).body;
      return {
        ok: false,
        issues: body?.issues?.map((i) => i.message) ?? [body?.message ?? String(err)],
      };
    }
  },
};
