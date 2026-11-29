import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * Serves the built web app from the same server (self-hosting: one container, one address).
 * ERP4_WEB_DIR points at apps/web/dist. API paths are never served from disk; any other path
 * that is not a file gets index.html (the app routes in the browser).
 */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

export function serveWeb(app: FastifyInstance, dir: string | undefined): void {
  if (!dir) return;
  const root = resolve(dir);
  app.setNotFoundHandler(async (req, reply) => {
    let path: string;
    try {
      path = decodeURIComponent(req.url.split('?')[0] ?? '/');
    } catch {
      return reply.code(400).send({ error: 'bad_path' });
    }
    if (req.method !== 'GET' || /^\/(v1|mcp|\.well-known)(\/|$)/.test(path))
      return reply.code(404).send({ error: 'not_found' });
    // Only files inside the web folder; anything else is the app itself.
    let file = resolve(join(root, path));
    if (file !== root && !file.startsWith(root + sep))
      return reply.code(404).send({ error: 'not_found' });
    const isFile = await stat(file)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!isFile) file = join(root, 'index.html');
    const body = await readFile(file).catch(() => null);
    if (!body) return reply.code(404).send({ error: 'not_found' });
    const assets = file.includes(`${sep}assets${sep}`);
    return (
      reply
        .header('cache-control', assets ? 'public, max-age=31536000, immutable' : 'no-cache')
        .header('x-content-type-options', 'nosniff')
        // Never inside another site's frame (clickjacking); no referrer to other sites.
        .header('x-frame-options', 'DENY')
        .header(
          'content-security-policy',
          "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
        )
        .header('referrer-policy', 'strict-origin-when-cross-origin')
        .type(TYPES[extname(file)] ?? 'application/octet-stream')
        .send(body)
    );
  });
}
