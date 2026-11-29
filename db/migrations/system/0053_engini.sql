-- 0053: Engini is ERP4's integration and automation engine (29.11.2026). Each company connects
-- its Engini account with one workspace-scoped API key (sealed with ERP4_SECRET_KEY). ERP4 keeps
-- the basics inside (set a field, notify, WhatsApp, AI); everything that reaches other systems
-- runs as Engini workflows, built and watched from ERP4.
create table intg.engini_account (
  company_id uuid primary key references core.company (id),
  key_sealed text not null,
  key_hint text not null,
  workspace_id text not null,
  environment_id text,
  workspace_name text,
  account_email text,
  connected_by uuid not null,
  connected_at timestamptz not null default now()
);
alter table intg.engini_account enable row level security;
create policy tenant on intg.engini_account to erp4_app
  using (company_id = any (core.current_company_ids()))
  with check (company_id = any (core.current_company_ids()));
grant select, insert, update, delete on intg.engini_account to erp4_app;

-- ERP4 events that start an Engini workflow (the workflow's webhook, signed by ERP4).
create table intg.engini_automation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  workflow_id bigint not null,
  name text not null check (length(name) between 1 and 200),
  scope text not null,
  webhook_id uuid references intg.webhook (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, workflow_id)
);
alter table intg.engini_automation enable row level security;
create policy tenant on intg.engini_automation to erp4_app
  using (company_id = any (core.current_company_ids()))
  with check (company_id = any (core.current_company_ids()));
grant select, insert, update, delete on intg.engini_automation to erp4_app;
