# Contributing to ERP4

Thank you for helping build ERP4, a source-available, self-hosted, AI-native ERP. This guide covers what we accept, how changes are checked and what we need from you.

## Before you start

- Read [`docs/erp-rules.md`](docs/erp-rules.md). These rules are not style: posted documents never change, every write goes through the command bus, every table has row-level security per company, and money uses exact decimals. A pull request that breaks a rule is refused.
- Read the license: the core is under the Sustainable Use License ([`LICENSE`](LICENSE)). Folders and files with `.custom` in the name are the paid tier ([`LICENSE_CUSTOM.md`](LICENSE_CUSTOM.md)). We do not accept outside changes to `.custom` code.
- Sign the contributor license agreement. The CLA bot asks on your first pull request. We need it to keep the core free to use while offering the paid tier.

## What we welcome

Integrations with other systems and automations are built in [Engini](https://engini.ai), not in ERP4 (invariant 12). Pull requests that add connectors, webhook builders or workflow engines are refused.

- Fixes, with a test that fails before the fix.
- Modules and screens (`modules/`), document templates, reports, translations (Hebrew and English) and accessibility improvements.
- Regulation for other countries, in its own package, with sources for every rule.

Open an issue first for anything large, so we can agree on the design before you write it.

## Setting up

```bash
pnpm install
cp .env.example .env
pnpm db:migrate
pnpm db:seed
pnpm dev
```

## How your pull request is checked

1. **CI:** lint, types, all tests against a real PostgreSQL, build, dependency licenses.
2. **A maintainer** reviews and merges. Changes to money flows, security or migrations need two maintainers.

## Rules for code

- TypeScript strict. No `any` in new code.
- Every write is a command (`defineCommand`): validated, company-scoped, idempotent, audited.
- New tables: `company_id`, RLS policy, and grants only to `erp4_app`. Migrations go forward only; never edit a migration that has shipped.
- User-facing text is in `packages/i18n` in Hebrew and English. Use logical CSS (`start`, `end`), never `left` or `right`.
- Tests: an integration test for every command and every rule you add.

## Security

Do not open public issues for vulnerabilities. Report them privately as described in [`SECURITY.md`](SECURITY.md); we answer within three business days.
