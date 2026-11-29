// Fails if any installed dependency has a license outside the allow-list. Run: pnpm licenses:check
import { execFileSync } from 'node:child_process';
import { isLicenseAllowed } from '../packages/config/src/license-policy.ts';

/** Packages reviewed by hand whose license field is missing or non-SPDX. Add with a reason. */
const REVIEWED = new Map<string, string>([
  // The Unlicense dedicates the code to the public domain (more permissive than MIT). Pulled in by
  // @anthropic-ai/sdk through standardwebhooks. Reviewed 29.11.2026.
  ['fast-sha256', 'Unlicense: public-domain dedication, no conditions'],
]);

interface PkgInfo {
  name: string;
  versions?: string[];
}
const raw = execFileSync('pnpm', ['licenses', 'list', '--json'], { encoding: 'utf8' });
const byLicense = JSON.parse(raw) as Record<string, PkgInfo[]>;
const violations: string[] = [];
for (const [license, pkgs] of Object.entries(byLicense)) {
  if (isLicenseAllowed(license)) continue;
  for (const p of pkgs) {
    if (!REVIEWED.has(p.name))
      violations.push(`${p.name}@${p.versions?.join(',') ?? '?'}: ${license}`);
  }
}
if (violations.length) {
  console.error(`License gate failed (${violations.length}):\n  ${violations.join('\n  ')}`);
  process.exit(1);
}
console.log('License gate passed.');
