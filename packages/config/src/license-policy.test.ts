import { describe, expect, it } from 'vitest';
import { isLicenseAllowed } from './license-policy.ts';

describe('license policy', () => {
  it.each(['MIT', 'Apache-2.0', 'PostgreSQL', '(MIT OR GPL-3.0)', 'MIT AND ISC'])(
    'allows %s',
    (l) => expect(isLicenseAllowed(l)).toBe(true),
  );
  it.each([
    'GPL-3.0',
    'AGPL-3.0',
    'LGPL-3.0',
    'BUSL-1.1',
    'Elastic-2.0',
    'SSPL-1.0',
    'MIT AND GPL-2.0',
    'Unknown',
    '',
  ])('rejects %s', (l) => expect(isLicenseAllowed(l)).toBe(false));
});
