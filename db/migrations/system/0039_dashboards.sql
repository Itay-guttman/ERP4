-- 0039: dashboards: widgets (key figure, bar, line, pie, table) over the screens' read-only lists,
-- built by hand or from a question in plain language. Saved per company.
create schema if not exists dash;
grant usage on schema dash to erp4_app;
create table dash.dashboard (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  name text not null check (length(name) between 1 and 120),
  widgets jsonb not null default '[]' check (jsonb_typeof(widgets) = 'array' and jsonb_array_length(widgets) <= 30),
  created_by uuid not null,
  updated_at timestamptz not null default now()
);
select core.tenant_table('dash.dashboard', true);
