#!/usr/bin/env node
/* global process, fetch, URL */
// erp4: ERP4 from the terminal, for people and AI agents. No dependencies; Node 18+.
//
//   erp4 login --url https://erp.acme.com --token erp4_…   (saved in ~/.config/erp4/config.json, 600)
//   erp4 whoami
//   erp4 companies
//   erp4 catalog [--search invoice]
//   erp4 list ar.customer [--q acme] [--all]
//   erp4 query ledger.trialBalance asOf=2026-12-31
//   erp4 run ar.createCustomer code=C9 nameHe="לקוח" nameEn=Customer currency=ILS
//   erp4 run sales.createSO --input order.json [--key my-retry-key]
//   erp4 print ar.invoice <id> > invoice.html
//
// Every command prints JSON (pretty in a terminal, compact with --json) and exits non-zero on
// failure: 1 usage, 2 not logged in, 3 refused by ERP4 (4xx), 4 server or network (5xx).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const CONFIG = join(
  process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'erp4',
  'config.json',
);
const argv = process.argv.slice(2);
const flags = {};
const args = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=', 2);
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  } else args.push(a);
}
const compact = flags.json === true || !process.stdout.isTTY;
const print = (v) =>
  process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, compact ? 0 : 2)}\n`);
const fail = (code, message, extra) => {
  process.stderr.write(`${JSON.stringify({ error: message, ...extra })}\n`);
  process.exit(code);
};

const loadConfig = () => {
  try {
    return JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    return {};
  }
};
const cfg = loadConfig();
const baseUrl = String(flags.url ?? process.env.ERP4_URL ?? cfg.url ?? '').replace(/\/+$/, '');
const token = String(flags.token ?? process.env.ERP4_TOKEN ?? cfg.token ?? '');
let companyId = flags.company ?? process.env.ERP4_COMPANY ?? cfg.companyId;

async function api(method, path, { query = {}, body, headers = {}, soft404 = false } = {}) {
  if (!baseUrl || !token)
    fail(2, 'not logged in: erp4 login --url <ERP4 address> --token <erp4_…>');
  const url = new URL(baseUrl + path);
  for (const [k, v] of Object.entries(query))
    if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    fail(4, `cannot reach ${baseUrl}: ${e.message}`);
  }
  const text = await r.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* HTML */
  }
  if (r.status === 404 && soft404) return undefined;
  if (!r.ok) {
    const msg =
      data?.issues?.map((i) => i.message).join('; ') ??
      data?.message ??
      data?.error ??
      r.statusText;
    fail(r.status >= 500 ? 4 : 3, msg, { status: r.status, code: data?.error });
  }
  return data;
}

const company = async () => {
  if (companyId) return companyId;
  const me = await api('GET', '/v1/me');
  companyId = me.companyIds?.[0];
  if (!companyId) fail(3, 'this token reaches no company');
  return companyId;
};
/**
 * key=value pairs → an object. Numbers, booleans and JSON values are parsed, except for fields
 * the schema declares as text (code=1001 and vatId=0123… stay strings).
 */
const pairs = (list, schema) =>
  Object.fromEntries(
    list.map((p) => {
      const i = p.indexOf('=');
      if (i < 1) fail(1, `expected key=value, got ${p}`);
      const k = p.slice(0, i);
      const raw = p.slice(i + 1);
      let v = raw;
      const declared = schema?.properties?.[k]?.type;
      if (declared === 'string' || (Array.isArray(declared) && declared.includes('string')))
        return [k, raw];
      if (/^(true|false|null|-?\d+(\.\d+)?|[[{].*)$/s.test(raw) && !/^0\d/.test(raw)) {
        try {
          v = JSON.parse(raw);
        } catch {
          v = raw;
        }
      }
      return [k, v];
    }),
  );

const [cmd, ...rest] = args;
switch (cmd) {
  case 'login': {
    if (!flags.url || !flags.token)
      fail(1, 'erp4 login --url <ERP4 address> --token <erp4_…> [--company <id>]');
    const next = {
      url: String(flags.url).replace(/\/+$/, ''),
      token: String(flags.token),
      companyId: flags.company,
    };
    const r = await fetch(`${next.url}/v1/me`, {
      headers: { authorization: `Bearer ${next.token}` },
    }).catch((e) => fail(4, `cannot reach ${next.url}: ${e.message}`));
    if (!r.ok) fail(3, 'ERP4 refused this token', { status: r.status });
    const me = await r.json();
    mkdirSync(join(CONFIG, '..'), { recursive: true });
    writeFileSync(
      CONFIG,
      JSON.stringify({ ...next, companyId: next.companyId ?? me.companyIds?.[0] }, null, 2),
      { mode: 0o600 },
    );
    print({ ok: true, url: next.url, companies: me.companyIds, saved: CONFIG });
    break;
  }
  case 'logout':
    if (existsSync(CONFIG)) writeFileSync(CONFIG, '{}', { mode: 0o600 });
    print({ ok: true });
    break;
  case 'whoami':
    print(await api('GET', '/v1/me'));
    break;
  case 'companies':
    print(await api('GET', '/v1/core/companies', { query: { companyId: await company() } }));
    break;
  case 'catalog': {
    const c = await api('GET', '/v1/catalog');
    const s = typeof flags.search === 'string' ? flags.search.toLowerCase() : '';
    const pick = (x) => !s || `${x.name} ${x.summary}`.toLowerCase().includes(s);
    print(
      flags.full
        ? { commands: c.commands.filter(pick), queries: c.queries.filter(pick) }
        : {
            commands: c.commands.filter(pick).map((x) => ({ name: x.name, summary: x.summary })),
            queries: c.queries
              .filter(pick)
              .map((x) => ({ name: x.name, path: x.path, summary: x.summary })),
          },
    );
    break;
  }
  case 'describe': {
    if (!rest[0]) fail(1, 'erp4 describe <command or query>');
    const c = await api('GET', '/v1/catalog');
    const hit =
      c.commands.find((x) => x.name === rest[0]) ?? c.queries.find((x) => x.name === rest[0]);
    if (!hit) fail(3, `no command or query ${rest[0]}`);
    print(hit);
    break;
  }
  case 'list': {
    if (!rest[0]) fail(1, 'erp4 list <screen> [--q text] [--all]');
    const query = { companyId: await company(), q: flags.q, all: flags.all ? '1' : undefined };
    // A form first; a module entity when there is no form by that name.
    const r = await api('GET', `/v1/f/${encodeURIComponent(rest[0])}`, { query, soft404: true });
    print(
      r !== undefined ? r : await api('GET', `/v1/e/${encodeURIComponent(rest[0])}`, { query }),
    );
    break;
  }
  case 'query': {
    if (!rest[0]) fail(1, 'erp4 query <name> [key=value …]');
    const c = await api('GET', '/v1/catalog');
    const q = c.queries.find((x) => x.name === rest[0]);
    if (!q) fail(3, `no query ${rest[0]} (erp4 catalog --search …)`);
    print(
      await api('GET', q.path, {
        query: { companyId: await company(), ...pairs(rest.slice(1), q.params) },
      }),
    );
    break;
  }
  case 'run': {
    if (!rest[0])
      fail(1, 'erp4 run <command> [key=value …] [--input file.json] [--key idempotency-key]');
    const fromFile =
      typeof flags.input === 'string'
        ? JSON.parse(readFileSync(flags.input === '-' ? 0 : flags.input, 'utf8'))
        : {};
    const schema =
      rest.length > 1
        ? (await api('GET', '/v1/catalog')).commands.find((x) => x.name === rest[0])?.input
        : undefined;
    const body = { companyId: await company(), ...fromFile, ...pairs(rest.slice(1), schema) };
    const key = typeof flags.key === 'string' ? flags.key : randomUUID();
    const r = await api('POST', `/v1/commands/${encodeURIComponent(rest[0])}`, {
      body,
      headers: { 'idempotency-key': key },
    });
    print({ ...r, idempotencyKey: key });
    break;
  }
  case 'print': {
    if (!rest[1]) fail(1, 'erp4 print <form> <id> [--variant quote]');
    const html = await api(
      'GET',
      `/v1/print/${encodeURIComponent(rest[0])}/${encodeURIComponent(rest[1])}`,
      {
        query: { companyId: await company(), variant: flags.variant },
        headers: { 'x-erp4-csrf': '1', accept: 'text/html' },
      },
    );
    process.stdout.write(html);
    break;
  }
  default:
    print({
      usage: 'erp4 <command>',
      commands: {
        login: 'erp4 login --url <ERP4 address> --token <erp4_…> [--company <id>]',
        whoami: 'who the token acts as',
        companies: 'the companies the token reaches',
        catalog: 'every command and query [--search text] [--full]',
        describe: 'erp4 describe <command or query> (its JSON schema)',
        list: 'erp4 list <screen> [--q text] [--all]',
        query: 'erp4 query <name> [key=value …]',
        run: 'erp4 run <command> [key=value …] [--input file.json|-] [--key idempotency-key]',
        print: 'erp4 print <form> <id> [--variant quote] > doc.html',
      },
      exitCodes: {
        0: 'ok',
        1: 'usage',
        2: 'not logged in',
        3: 'refused by ERP4',
        4: 'server or network',
      },
    });
    if (cmd && cmd !== 'help' && cmd !== '--help') process.exit(1);
}
