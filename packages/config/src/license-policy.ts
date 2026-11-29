/** Dependency license allow-list (docs/invariants.md, "Licensing rules"). */
export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'ISC',
  'PostgreSQL',
  'MPL-2.0',
  'OFL-1.1',
  'BlueOak-1.0.0',
  'CC0-1.0',
]);

/**
 * True when an SPDX expression is acceptable. "A OR B" passes if any option is allowed;
 * "A AND B" passes only if all are. Anything unknown fails.
 */
export function isLicenseAllowed(expression: string): boolean {
  const cleaned = expression.replace(/[()]/g, '').trim();
  if (!cleaned) return false;
  if (/\sAND\s/.test(cleaned)) {
    return cleaned.split(/\s+AND\s+/).every((id) => isLicenseAllowed(id));
  }
  return cleaned.split(/\s+OR\s+/).some((id) => ALLOWED_LICENSES.has(id.trim()));
}
