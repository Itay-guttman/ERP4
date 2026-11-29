# ERP4 from code: API, SDK and CLI

Every screen and button in ERP4 is a query or a command in the catalog. The same catalog is open
to code through four doors. They all use the same rules as the app: company scoping, validation,
idempotency, audit, and the approval queue for agent tokens in approval mode.

| Door     | For                                       | Where                                                             |
| -------- | ----------------------------------------- | ----------------------------------------------------------------- |
| REST API | any language                              | `GET /v1/catalog`, `GET <query path>`, `POST /v1/commands/<name>` |
| MCP      | Claude, ChatGPT, Codex, Cursor            | `/mcp` with OAuth 2.1 ([headless.md](headless.md))                |
| SDK      | TypeScript / JavaScript apps              | `packages/sdk` (`@erp4/sdk`)                                      |
| CLI      | terminal, scripts, AI agents with a shell | `packages/cli` (`erp4`)                                           |

## Get a token

Settings → Developers → New token. Pick the companies and whether it may write. A token can be
set to approval mode: its commands wait in the approval queue until a person approves them.
Agent tokens can never manage tokens, automations or settings.

## REST API

```bash
curl -H "authorization: Bearer $ERP4_TOKEN" https://erp.acme.com/v1/catalog
curl -X POST -H "authorization: Bearer $ERP4_TOKEN" -H "content-type: application/json" \
  -H "idempotency-key: $(uuidgen)" https://erp.acme.com/v1/commands/ar.createCustomer \
  -d '{"companyId":"…","code":"C9","nameHe":"לקוח","nameEn":"Customer","currency":"ILS"}'
```

Send the same `idempotency-key` to retry safely: the second call returns the first result with
`replayed: true`.

## SDK

```ts
import { ERP4, ERP4Error } from '@erp4/sdk';

const erp = new ERP4({ baseUrl: 'https://erp.acme.com', token: process.env.ERP4_TOKEN });
const [company] = await erp.companies();
const customers = await erp.list('ar.customer', { companyId: company.id, q: 'acme' });
const tb = await erp.query('ledger.trialBalance', { companyId: company.id, asOf: '2026-12-31' });
try {
  await erp.run('ar.createCustomer', {
    companyId: company.id,
    code: 'C9',
    nameHe: 'לקוח',
    nameEn: 'Customer',
    currency: 'ILS',
  });
} catch (e) {
  if (e instanceof ERP4Error) console.error(e.status, e.code, e.message);
}
```

`ERP4_URL`, `ERP4_TOKEN` and `ERP4_COMPANY` are read from the environment when not passed.
Works in Node 18+, Deno, Bun and browsers.

## CLI

No dependencies, Node 18+.

```bash
node packages/cli/bin/erp4.mjs login --url https://erp.acme.com --token erp4_…
erp4 whoami
erp4 catalog --search invoice
erp4 describe ar.createCustomer
erp4 list ar.customer --q acme
erp4 query ledger.trialBalance asOf=2026-12-31
erp4 run ar.createCustomer code=C9 nameHe="לקוח" nameEn=Customer currency=ILS
erp4 run sales.createSO --input order.json --key my-retry-key
erp4 print ar.invoice <id> > invoice.html
```

The login is saved in `~/.config/erp4/config.json` (mode 600). `ERP4_URL`, `ERP4_TOKEN` and
`ERP4_COMPANY` override it. Output is JSON (compact with `--json` or when piped).

Exit codes: 0 ok, 1 usage, 2 not logged in, 3 refused by ERP4 (4xx), 4 server or network (5xx).
