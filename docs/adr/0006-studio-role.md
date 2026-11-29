# ADR-0006: A limited role applies changesets

Status: accepted (2026-11-28)

## Decision

Approved changesets are applied by `erp4_studio`, a login role that can create tables in schema `ext`, write `meta.*`, reference `core.company`/`core.app_user`, read user roles, and append installation-level audit rows. It is not the owner and cannot alter `core`, `ledger`, `audit` structure or any module schema. The server holds the runtime login (`erp4_runtime`) and the studio login; the owner login is used only by the migrate step and is removed from the server environment.

## Notes

- Studio owns the `ext` tables it creates; they use FORCE ROW LEVEL SECURITY so ownership grants no data access. The owner login never writes `ext` data (a trigger planted by studio would otherwise run with owner rights).
- Tenant policies are bound `TO erp4_app` (migration 0006).
- Today any user with the `owner` role in one company may change the installation schema, and proposer and approver may be the same person. Two-person approval and a dedicated `schema_admin` role are planned before multi-company pilots.

## Why

The server must apply prompt-built changes without a DBA, but must never hold credentials that can rewrite the ledger or audit schemas (spec 5.6 guardrails, docs/invariants.md invariants 2 and 8).
