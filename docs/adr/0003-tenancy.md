# ADR-0003: Tenancy

Status: accepted (2026-11-28)

## Decision

- Self-hosted: one database per installation, many legal entities (`core.company`) inside.
- ERP4 cloud (`app.erp-4.com`): database per tenant; schema per tenant only if cost forces it later.
- Row-Level Security on `company_id` is always on, keyed by `SET LOCAL app.company_ids` and `app.principal_id` per transaction.
- Roles: the owner runs migrations and setup only. `erp4_app` (NOLOGIN) holds runtime grants. The server logs in as `erp4_runtime` (LOGIN NOINHERIT, member of `erp4_app`) and each transaction runs `SET LOCAL ROLE erp4_app`, so `RESET ROLE` leaves no privileges. Tests use the same runtime login.
- The audit log is under RLS too (rows with no company are visible only to the owner); the chain head lives in a one-row table locked per append.
- Known limit: code running on a session can call `set_config` to widen `app.company_ids`. Handlers are trusted code; AI never runs SQL (invariant 8).
