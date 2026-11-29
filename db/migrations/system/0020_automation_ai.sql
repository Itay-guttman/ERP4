-- 0020: automations (rules that run a catalog command, by hand or daily) and AI workers
-- (named API tokens with instructions; the agent itself runs in the user's tool over MCP).
create schema if not exists auto;
grant usage on schema auto to erp4_app;

create table auto.rule (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  trigger text not null default 'manual' check (trigger in ('manual', 'daily')),
  command text not null,
  input_json text not null default '{}',
  enabled boolean not null default true,
  unique (id, company_id)
);
select core.tenant_table('auto.rule');

create table auto.run (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  rule_id uuid not null,
  run_on date not null default current_date,
  trigger text not null check (trigger in ('manual', 'daily')),
  ok boolean not null,
  result jsonb,
  error text,
  ran_by uuid not null,
  ran_at timestamptz not null default now(),
  foreign key (rule_id, company_id) references auto.rule (id, company_id)
);
-- The daily trigger runs a rule at most once a day.
create unique index on auto.run (rule_id, run_on) where trigger = 'daily';
alter table auto.run enable row level security;
create policy tenant on auto.run to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on auto.run to erp4_app;

alter table core.api_token add column instructions text check (length(instructions) <= 20000);

-- The scheduler has no user session: this lists enabled daily rules that have not run today.
create or replace function auto.due_daily_rules()
returns table (id uuid, company_id uuid, created_by uuid)
language sql security definer set search_path = auto, pg_temp as $$
  select r.id, r.company_id, r.created_by from auto.rule r
   where r.enabled and r.trigger = 'daily'
     and not exists (select 1 from auto.run x where x.rule_id = r.id and x.trigger = 'daily' and x.run_on = current_date);
$$;
revoke all on function auto.due_daily_rules() from public;
grant execute on function auto.due_daily_rules() to erp4_app;
