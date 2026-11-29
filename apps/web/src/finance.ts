import { loadIdentity } from './api.ts';

/** Client for the finance endpoints (commands and reports). */

export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const id = await loadIdentity();
  const r = await fetch(path, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      'x-erp4-user': id.userId,
      'x-erp4-companies': id.companyIds.join(','),
      ...(init.headers ?? {}),
    },
  });
  const body = (await r.json().catch(() => ({}))) as T & {
    error?: string;
    message?: string;
    issues?: { message: string }[];
  };
  if (!r.ok) {
    const msg =
      body.issues?.map((i) => i.message).join('; ') ?? body.message ?? body.error ?? r.statusText;
    throw new Error(msg);
  }
  return body;
}

const company = async () => (await loadIdentity()).companyId;

export async function read<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const qs = new URLSearchParams({ companyId: await company(), ...params });
  return call<T>(`${path}?${qs.toString()}`);
}

/**
 * One Idempotency-Key per distinct submission: a double-click or a retry of the same form
 * reuses the key, so the server replays instead of issuing a second document. The key is
 * dropped after success, so a deliberate second submission later gets a new one.
 */
const pendingKeys = new Map<string, string>();

export async function command<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const payload = JSON.stringify({ companyId: await company(), ...body });
  const fingerprint = `${name}:${payload}`;
  const key = pendingKeys.get(fingerprint) ?? crypto.randomUUID();
  pendingKeys.set(fingerprint, key);
  const r = await call<{ result: T }>(`/v1/commands/${name}`, {
    method: 'POST',
    headers: { 'idempotency-key': key },
    body: payload,
  });
  pendingKeys.delete(fingerprint);
  return r.result;
}

export const today = (): string => new Date().toISOString().slice(0, 10);
