-- 0001: base schemas. Each module owns its own schema (spec 3.1).
create schema if not exists core;
create schema if not exists meta;
create schema if not exists ledger;
create schema if not exists audit;
create schema if not exists outbox;
create schema if not exists ext;
