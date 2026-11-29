import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en, he } from './index.ts';

describe('i18n bundles', () => {
  it('have the same keys in Hebrew and English, none empty', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(he).sort());
    for (const [k, v] of [...Object.entries(he), ...Object.entries(en)]) {
      expect(v.trim(), k).not.toBe('');
    }
  });

  it('every t() key used in the web app exists', () => {
    const root = fileURLToPath(new URL('../../../apps/web/src', import.meta.url));
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.tsx') || p.endsWith('.ts')) files.push(p);
      }
    };
    walk(root);
    const used = new Set<string>();
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bt\(\s*'([a-zA-Z0-9_.]+)'/g))
        used.add(m[1]!);
    }
    const missing = [...used].filter((k) => !(k in he));
    expect(missing).toEqual([]);
  });

  it('the web app uses no physical left/right utilities (RTL lint)', () => {
    const root = fileURLToPath(new URL('../../../apps/web/src', import.meta.url));
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.tsx')) {
          const src = readFileSync(p, 'utf8');
          if (
            /\b(ml|mr|pl|pr|left|right|border-l|border-r|rounded-l|rounded-r|text-left|text-right)-/.test(
              src,
            )
          ) {
            offenders.push(p);
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
