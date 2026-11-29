import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { serveWeb } from './web-static.ts';

describe('serving the web app (self-host)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'erp4-web-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<div id="root"></div>');
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(tmpdir(), 'erp4-secret.txt'), 'secret');
  const app = Fastify();
  serveWeb(app, dir);

  it('serves files, falls back to the app, never serves API paths or files outside', async () => {
    const js = await app.inject({ url: '/assets/app.js' });
    expect(js.headers['content-type']).toContain('javascript');
    expect(js.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ url: '/sales/orders' })).body).toContain('root');
    expect((await app.inject({ url: '/v1/nothing' })).statusCode).toBe(404);
    const out = await app.inject({ url: '/..%2Ferp4-secret.txt' });
    expect(out.body).not.toContain('secret');
  });
});
