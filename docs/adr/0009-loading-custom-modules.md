# ADR-0009: Loading ERP4 Custom modules

Status: accepted (2026-11-28)

## Context

ADR-0002 forbids core code from importing `.custom` code, but the server must expose the
Custom features (the Israeli regulation pack first) when they are licensed.

## Decision

- A Custom module is a workspace package in a `*.custom` directory (for example
  `modules/reg-il.custom`, package `@erp4/reg-il`). It exports `register(app, deps)`.
- The server calls `registerCustomModules` at start-up. It imports the packages listed in
  `ERP4_CUSTOM_MODULES` by name (default `@erp4/reg-il`; empty disables all) and lets each one add
  its commands, routes and jobs. A package that is not installed is skipped, so a core-only build
  works unchanged.
- ESLint `no-restricted-imports` fails any static import of `@erp4/reg-il` or a `.custom` path
  from files outside `.custom` directories.
- Custom migrations live in the module (`modules/reg-il.custom/migrations`), run after the core
  ones, and are recorded as `reg-il.custom/<file>`. Core tables never reference Custom tables.
- Phase 6 adds the signed license key: `registerCustomModules` will skip unlicensed modules, and
  a lapsed license leaves Custom data readable (ADR-0002).
