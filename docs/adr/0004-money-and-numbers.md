# ADR-0004: Money and numeric policy

Status: accepted (2026-11-28)

## Decision

- SQL: `numeric(20,6)` for amounts, rates and quantities. TS: `decimal.js` through `packages/money`. JSON: decimal strings. Never JS `number` for money or quantities (lint bans `parseFloat`).
- Rounding: per currency ISO 4217 minor units and document policy, half-up unless a rule says otherwise; rounding differences post to a designated account by an approved posting rule.
- FX rates stored with type (spot, average, historical, budget), source and date; the rate used is snapshotted on the entry.
