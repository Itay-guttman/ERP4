import { describe, expect, it } from 'vitest';
import { isPrivate } from './providers.ts';

describe('provider URL guard', () => {
  it('refuses private, loopback and link-local addresses', () => {
    for (const ip of [
      '10.0.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.20.1.1',
      '192.168.1.5',
      '::1',
      'fd00::1',
      '::ffff:10.1.2.3',
      '::ffff:7f00:1',
      '0.0.0.0',
      '100.100.1.1',
      '198.18.0.1',
      '224.0.0.1',
      'fe80::1',
      '64:ff9b::a00:1',
      '2002:a00:1::1',
    ])
      expect(isPrivate(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111'])
      expect(isPrivate(ip)).toBe(false);
  });
});
