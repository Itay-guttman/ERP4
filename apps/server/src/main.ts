import pg from 'pg';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const runtime = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const studioUrl = process.env['DATABASE_STUDIO_URL'];
const studio = studioUrl ? new pg.Pool({ connectionString: studioUrl, max: 2 }) : undefined;
const devAuth = process.env['ERP4_DEV_AUTH'] === '1';
// Login cookies, the CSRF check and the SSO redirect address all depend on the public address.
if (!devAuth && !process.env['ERP4_PUBLIC_URL']) {
  console.error('ERP4_PUBLIC_URL is required (for example https://erp.example.com)');
  process.exit(1);
}
const app = buildApp({ runtime, studio }, { devAuth, port: config.port });

// Dev header auth is only safe on this machine: bind to localhost when it is on.
await app.listen({ port: config.port, host: devAuth ? '127.0.0.1' : '0.0.0.0' });
console.log(`ERP4 server listening on :${config.port}`);
