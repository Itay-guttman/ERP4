-- 0027: the AI layer (spec 7.1 path B). One provider per company, its key sealed with
-- ERP4_SECRET_KEY; a usage row for every model call, so the free credits meter and the
-- company's own spend can be shown. ERP4 works without any of this.
create schema if not exists ai;
grant usage on schema ai to erp4_app;

create table ai.provider (
  company_id uuid primary key references core.company (id),
  kind text not null check (kind in ('anthropic', 'openai', 'gemini', 'azure_openai', 'openai_compatible')),
  model text not null default '' check (length(model) <= 100),
  base_url text check (length(base_url) <= 500),
  key_sealed text,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
select core.tenant_table('ai.provider', true);

create table ai.usage (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  purpose text not null check (purpose in ('plan', 'ask')),
  provider text not null,
  model text not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  -- Credits count only calls on ERP4's own key (the free tier): 1 credit = 1,000 tokens.
  platform boolean not null default false,
  credits int not null default 0,
  used_by uuid not null,
  used_at timestamptz not null default now()
);
create index on ai.usage (company_id, used_at);
alter table ai.usage enable row level security;
create policy tenant on ai.usage to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on ai.usage to erp4_app;
