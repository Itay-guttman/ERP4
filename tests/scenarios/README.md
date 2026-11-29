# Scenario tests

End-to-end business scenarios (order-to-cash, procure-to-pay, month-end close) live here from Phase 2. Each scenario starts from `createTestDb()` + `seedSynthetic()` in `packages/testing`, runs only through the command bus, and asserts ledger tie-outs. They run nightly in CI and on demand locally, one at a time.
