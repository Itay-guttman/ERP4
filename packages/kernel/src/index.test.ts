import { describe, expect, it } from 'vitest';
import { KERNEL_VERSION } from './index.ts';

describe('kernel', () => {
  it('exposes a version', () => {
    expect(KERNEL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
