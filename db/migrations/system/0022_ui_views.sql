-- 0022: screen views. Screens show only required fields; users (or agents, or the chat) add more
-- with "+". The extra fields per screen are kept per company.
create schema if not exists ui;
grant usage on schema ui to erp4_app;
create table ui.view (
  company_id uuid not null references core.company (id),
  view text not null check (view ~ '^[a-z][a-z0-9_.]{0,100}$'),
  fields text[] not null default '{}' check (cardinality(fields) <= 100),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (company_id, view)
);
alter table ui.view enable row level security;
create policy tenant on ui.view to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on ui.view to erp4_app;
