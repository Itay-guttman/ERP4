-- migrate-priority 0001: the Priority connection per company. Credentials are sealed by the
-- application (AES-256-GCM, ERP4_SECRET_KEY); only people set them.
create schema if not exists prio;
grant usage on schema prio to erp4_app;
create table prio.connection (
  company_id uuid primary key references core.company (id),
  service_root text not null check (service_root ~ '^https://'),
  auth text not null check (auth in ('basic', 'token')),
  username text,
  secret_sealed text not null,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table prio.connection enable row level security;
create policy tenant on prio.connection to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on prio.connection to erp4_app;
