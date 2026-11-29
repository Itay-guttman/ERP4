# ADR-0001: Stack and shape

Status: accepted (2026-11-28)

## Decision

Modular monolith in one TypeScript monorepo (pnpm workspaces, Turborepo) plus a worker, on PostgreSQL 17+. Fastify + Zod for the API, Kysely with hand-written SQL migrations, pg-boss for jobs, React + Vite + TanStack + Radix/shadcn + Tailwind for the UI, i18next for he/en, Vitest/Playwright/fast-check for tests. Node.js 24 LTS (pinned through `.npmrc` `use-node-version`).

Local development uses native PostgreSQL (Homebrew), not Docker, because the dev Mac crashes under heavy parallel load. Docker Compose is the customer install and runs in CI.

## Why

One language for metadata renderer, validation and server; explicit SQL for the ledger and generated DDL; Postgres-only jobs so a small install needs no Redis. All dependencies are permissive (specs/research/licenses.md).

## Rejected

Forking Odoo (LGPL; base cannot be licensed n8n-style), ERPNext (GPL), Frappe (MIT but Python/MariaDB-first and trademark-restricted). Microservices or a database per module (an ERP needs atomic transactions across stock, AR and GL).
