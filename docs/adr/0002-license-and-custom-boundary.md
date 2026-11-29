# ADR-0002: License and the `.custom` boundary

Status: accepted (2026-11-28)

## Decision

- Core: Sustainable Use License 1.0, adopted from n8n (`LICENSE`). Free for internal business, personal and non-commercial use; free non-commercial distribution only.
- Paid tier "ERP4 Custom": files or directories with `.custom` in the name, under `LICENSE_CUSTOM.md` (modeled on n8n's `LICENSE_EE.md`), unlocked by a signed license key.
- Non-`.custom` code never imports `.custom` code. Features are enabled through a registry checked against the license key. A CI rule enforces the import boundary (added with the first `.custom` module).
- User-built customizations are called "extensions" (`ext` schema) in code, to avoid confusion with the tier name.
- Ending a Custom license never locks data: core accounting and export keep working; Custom features turn read-only.

## Why

The business model: free to start, with a paid annual license for migration, Israeli regulation, multi-entity, SSO and support. n8n's FAQ invites adoption of its license. ELv2 was rejected because it does not stop others selling copies.
