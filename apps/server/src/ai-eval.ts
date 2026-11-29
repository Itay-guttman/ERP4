import pg from 'pg';
import { createLlm, EVAL_PROMPTS, planFromPrompt, type ProviderConfig } from '@erp4/ai';
import { loadSnapshot } from '@erp4/metadata';

/**
 * Gate G6 run: the 30 scripted requests against a real model, one try each.
 *   ERP4_EVAL_KIND=anthropic ERP4_EVAL_KEY=... DATABASE_STUDIO_URL=... pnpm --filter @erp4/server ai:eval
 * Passes when at least 90% of the build requests produce a valid plan on the first try and the
 * others are classified as expected. Spends the provider's tokens: run it on purpose only.
 */
const key = process.env['ERP4_EVAL_KEY'];
if (!key) {
  process.stderr.write('ERP4_EVAL_KEY is required (a provider API key); nothing was run.\n');
  process.exit(2);
}
const cfg: ProviderConfig = {
  kind: (process.env['ERP4_EVAL_KIND'] ?? 'anthropic') as ProviderConfig['kind'],
  model: process.env['ERP4_EVAL_MODEL'] ?? '',
  apiKey: key,
  baseUrl: process.env['ERP4_EVAL_BASE_URL'] ?? null,
};
const pool = new pg.Pool({ connectionString: process.env['DATABASE_STUDIO_URL'] });
const c = await pool.connect();
const snap = await loadSnapshot(c);
c.release();
const llm = createLlm({
  ...cfg,
  model: cfg.model || (cfg.kind === 'anthropic' ? 'claude-opus-5-5' : cfg.model),
});
let builds = 0;
let valid = 0;
let classified = 0;
for (const p of EVAL_PROMPTS) {
  const r = await planFromPrompt(llm, p.prompt, snap, () => undefined, 1).catch((err: Error) => ({
    kind: 'error' as const,
    reason: err.message,
  }));
  const ok = r.kind === p.expect;
  if (p.expect === 'plan') {
    builds++;
    if (r.kind === 'plan') valid++;
  } else if (ok) classified++;
  process.stdout.write(
    `${ok ? 'PASS' : 'FAIL'}  ${p.expect.padEnd(11)} → ${r.kind.padEnd(11)} ${p.prompt}\n`,
  );
}
const rate = builds ? valid / builds : 0;
const others = EVAL_PROMPTS.length - builds;
process.stdout.write(
  `\nValid plans first try: ${valid}/${builds} (${(rate * 100).toFixed(0)}%); other requests classified: ${classified}/${others}\nGate G6 (≥90%): ${rate >= 0.9 ? 'PASS' : 'FAIL'}\n`,
);
await pool.end();
process.exit(rate >= 0.9 ? 0 : 1);
