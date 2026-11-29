import pg from 'pg';
import { asApp, hashPassword, passwordRule } from './auth.ts';

/**
 * Sets a person's password from the terminal (the first owner, before anyone can log in):
 *   DATABASE_URL=... pnpm --filter @erp4/server auth:set-password you@company.com
 * The password is typed (hidden), never passed on the command line.
 */
const email = (process.argv[2] ?? '').trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('usage: auth:set-password <email>');
  process.exit(1);
}

async function ask(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').split('\n')[0] ?? '';
  }
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve) => {
    let s = '';
    const on = (b: Buffer) => {
      const ch = b.toString('utf8');
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', on);
        process.stdout.write('\n');
        resolve(s);
      } else if (ch === '\u0003') process.exit(130);
      else if (ch === '\u007f') s = s.slice(0, -1);
      else s += ch;
    };
    stdin.on('data', on);
  });
}

const pw = await ask(`New password for ${email}: `);
const ok = passwordRule.safeParse(pw);
if (!ok.success) {
  console.error(`Not set: ${ok.error.issues.map((i) => i.message).join(', ')}`);
  process.exit(1);
}
if (process.stdin.isTTY && (await ask('Again: ')) !== pw) {
  console.error('Not set: the passwords differ');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'], max: 1 });
const hash = await hashPassword(pw);
const done = await asApp(pool, async (c) => {
  const u = (
    await c.query<{ user_id: string; active: boolean }>(
      'select user_id, active from core.auth_password_lookup($1)',
      [email],
    )
  ).rows[0];
  if (!u) return 'no user with this e-mail (an owner adds people first)';
  if (!u.active) return 'this user is disabled';
  await c.query('select core.auth_set_password($1,$2)', [u.user_id, hash]);
  return null;
});
await pool.end();
if (done) {
  console.error(`Not set: ${done}`);
  process.exit(1);
}
console.log(`Password set for ${email}.`);
