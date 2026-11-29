import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { z } from 'zod';

/**
 * ERP4 Custom license keys (spec 9.3, ADR-0002, ADR-0010). A key is an Ed25519-signed payload,
 * verified offline: no phone-home and no kill switch. The key decides only whether Custom
 * features may write; reads and exports always continue, so a lapsed license never locks data.
 *
 * Format: `ERP4-1.<base64url(payload JSON)>.<base64url(signature)>`.
 */

export const licensePayload = z.object({
  /** Licensed organization (shown in Settings). */
  org: z.string().min(1).max(200),
  licenseId: z.string().min(1).max(100),
  /** Custom features, e.g. "reg-il", "migrate-priority"; "*" for all. */
  features: z.array(z.string().min(1).max(60)).min(1).max(100),
  issuedAt: z.iso.date(),
  expiresAt: z.iso.date(),
  /** Days after expiry during which everything keeps working, with a warning. */
  graceDays: z.number().int().min(0).max(365).default(30),
});
export type LicensePayload = z.infer<typeof licensePayload>;

export type LicenseState = 'valid' | 'grace' | 'lapsed' | 'missing' | 'invalid';

export interface LicenseStatus {
  /** 'dev': not enforced (development and tests); 'enforced': production rules apply. */
  mode: 'dev' | 'enforced';
  state: LicenseState;
  reason?: string;
  org?: string;
  licenseId?: string;
  features: string[];
  expiresAt?: string;
  graceUntil?: string;
}

export class LicenseError extends Error {}

const b64u = (b: Buffer) => b.toString('base64url');
const PREFIX = 'ERP4-1';

/** Issues a key (licensing tooling and tests only; the private key never ships). */
export function signLicense(
  payload: z.input<typeof licensePayload>,
  privateKeyPem: string,
): string {
  const p = licensePayload.parse(payload);
  const body = Buffer.from(JSON.stringify(p), 'utf8');
  const sig = sign(null, body, createPrivateKey(privateKeyPem));
  return `${PREFIX}.${b64u(body)}.${b64u(sig)}`;
}

/** Checks the signature and shape; says nothing about dates. */
export function verifyLicense(
  key: string,
  publicKeyPem: string,
): { ok: true; payload: LicensePayload } | { ok: false; reason: string } {
  const parts = key.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX)
    return { ok: false, reason: 'not an ERP4 license key' };
  const body = Buffer.from(parts[1] as string, 'base64url');
  const sig = Buffer.from(parts[2] as string, 'base64url');
  let good: boolean;
  try {
    good = verify(null, body, createPublicKey(publicKeyPem), sig);
  } catch {
    return { ok: false, reason: 'the license public key is unreadable' };
  }
  if (!good) return { ok: false, reason: 'the signature does not match' };
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, reason: 'the key payload is unreadable' };
  }
  const p = licensePayload.safeParse(json);
  if (!p.success) return { ok: false, reason: 'the key payload is not valid' };
  return { ok: true, payload: p.data };
}

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** The status of an installation's key on a given day. */
export function licenseStatus(opts: {
  key: string | null | undefined;
  publicKeyPem: string | null | undefined;
  enforced: boolean;
  today?: string;
}): LicenseStatus {
  const mode = opts.enforced ? 'enforced' : 'dev';
  if (!opts.key) return { mode, state: 'missing', features: [] };
  if (!opts.publicKeyPem)
    return { mode, state: 'invalid', reason: 'no license public key is configured', features: [] };
  const v = verifyLicense(opts.key, opts.publicKeyPem);
  if (!v.ok) return { mode, state: 'invalid', reason: v.reason, features: [] };
  const p = v.payload;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const graceUntil = addDays(p.expiresAt, p.graceDays);
  const state: LicenseState =
    today <= p.expiresAt ? 'valid' : today <= graceUntil ? 'grace' : 'lapsed';
  return {
    mode,
    state,
    org: p.org,
    licenseId: p.licenseId,
    features: p.features,
    expiresAt: p.expiresAt,
    graceUntil,
  };
}

/** May this Custom feature change data? Reads are never gated. */
export function featureWritable(s: LicenseStatus, feature: string): boolean {
  if (s.mode === 'dev') return true;
  if (s.state !== 'valid' && s.state !== 'grace') return false;
  return s.features.includes('*') || s.features.includes(feature);
}
