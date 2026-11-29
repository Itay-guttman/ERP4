# ADR-0007: Ledger balance and immutability rules

Status: accepted (2026-11-28)

## Decision

- Every entry balances in functional currency, checked by a deferred constraint trigger at commit. When all lines share one transaction currency, the entry must also balance in that currency. Mixed-currency entries (for example a USD payable settled from an ILS bank account) balance in functional currency only, which is the only meaningful common unit.
- Functional amounts are computed with decimal.js and rounded half-up to the functional currency's minor units. A difference of at most one minor unit per converted line posts to the company's rounding account; anything larger is rejected.
- Settlement and revaluation lines may fix their functional amount explicitly (`functionalAmount`), so open items close at their historical functional value and the difference posts to realized or unrealized FX.
- Posted entries and lines are immutable: the runtime role has no UPDATE/DELETE privilege, and triggers stop even the owner. Corrections are linked reversal entries; an entry can be reversed once.
- Journal numbers come from a locked per-company series row, never a Postgres sequence.
- Closed periods reject postings (in `ledger.post` and in a trigger) and never reopen automatically.
