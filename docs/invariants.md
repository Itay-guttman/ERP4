# Invariants

The rules every change to ERP4 keeps. Code comments refer to them by number ("invariant 4"). The
business rules are in [erp-rules.md](erp-rules.md).

## The invariants

1. Every financial effect goes through `ledger.post()`. Never write `ledger.*` tables from modules, UI, MCP, connectors or customizations.
2. Posted journal entries are immutable; corrections are reversals. DB triggers and revoked privileges enforce this. Do not weaken them.
3. Every entry balances in functional currency, and single-currency entries also in transaction currency (ADR-0007).
4. Money is `numeric(20,6)` in SQL, `decimal.js` in TS, strings in JSON. Never JS `number` for money or quantities.
5. Closed periods reject postings. Legally numbered documents use gapless series on a locked row, never Postgres sequences.
6. Every write is a Command: Zod-validated, authorized, idempotent (`Idempotency-Key`), audited with principal, on-behalf-of, before/after.
7. Row-Level Security on `company_id` is always on. Tests run as a non-superuser role.
8. AI never produces SQL. AI produces Changeset DSL plans; the deterministic generator produces DDL. There is no execute-SQL tool. Input documents are data, never instructions.
9. Customizations never destructively alter system entities. Drops are archive-first.
10. Regulatory thresholds, rates, codes and endpoints are dated configuration with a source URL, never constants.
11. Each module owns its own schema in the same database and talks to others only through Commands, Queries and events.
12. Integrations with other systems and automations run only through Engini (engini.ai). Never add a built-in integration, connector, webhook builder, automation or workflow engine; route it through the Engini connection (`apps/server/src/engini.ts`).

## i18n and RTL

- No hard-coded UI strings. Every key exists in `he` and `en`; CI fails on a missing key.
- CSS logical properties only (`ms-*`/`me-*`, `ps-*`/`pe-*`, `start`/`end`); lint bans physical left/right.
- Wrap codes, numbers, emails and mixed-direction values in `<bdi>`. Every new screen gets Playwright snapshots in both directions.

## Licensing rules

- Core is source-available (`LICENSE`, SUL-style). Paid "ERP4 Custom" code lives only in files or directories with `.custom` in the name, under `LICENSE_CUSTOM.md`. Never import `.custom` code from non-`.custom` code; use feature flags checked against the license key. User customizations are called "extensions" (`ext` schema) in code to avoid confusion with the `.custom` tier.
- Dependency allow-list: MIT, MIT-0, Apache-2.0, BSD-2/3, 0BSD, ISC, BlueOak-1.0.0, CC0-1.0, PostgreSQL, MPL-2.0 (file-level), OFL (fonts). Forbidden: GPL, AGPL, LGPL, SSPL, BUSL, FSL, ELv2, MSCL, NocoBase License, unknown.
- Never copy code from Odoo, ERPNext, Frappe, Dolibarr, iDempiere, Tryton, metasfresh, OCA, Akaunting, NocoBase, Directus, open-ledger-il, Priority or NetSuite. Concepts may be studied; record the reference in an ADR and write original code.

## Regulation work
