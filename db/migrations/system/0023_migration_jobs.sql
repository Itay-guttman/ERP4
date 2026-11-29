-- 0023: data migration jobs (spec: migration from Priority, NetSuite, CRMs and files). Each job
-- records the source, target, mapping and per-row outcome, for the reconciliation report.
create schema if not exists mig;
grant usage on schema mig to erp4_app;
create table mig.job (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  source text not null,
  target text not null,
  batch_key text not null,
  mapping jsonb not null,
  total int not null,
  created int not null,
  replayed int not null,
  failed int not null,
  errors jsonb not null default '[]',
  ran_by uuid not null,
  ran_at timestamptz not null default now()
);
create index on mig.job (company_id, ran_at desc);
alter table mig.job enable row level security;
create policy tenant on mig.job to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on mig.job to erp4_app;
