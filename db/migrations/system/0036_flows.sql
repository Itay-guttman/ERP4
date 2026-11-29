-- 0036: automations (BPM) per screen and across the organization (Itay, 29.11.2026).
-- A flow: when (a record is created / updated / a field becomes a value / every day / by hand)
-- and if (conditions) then (set a field, create a record, notify someone, run a command).
-- Events come from the audit log, so every write in ERP4, by people, agents or imports, can
-- start a flow. Actions run through the command bus as the flow's owner, with the owner's rights:
-- an automation can never do what its owner may not, and never edits a posted document.
create table auto.flow (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  name text not null check (length(name) between 1 and 120),
  -- A screen (e.g. 'sales.so', 'crm.lead') or '*' for any screen (organization-wide).
  scope text not null check (scope ~ '^(\*|[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)$'),
  trigger text not null check (trigger in ('created', 'updated', 'field_equals', 'daily', 'manual')),
  trigger_field text check (trigger_field ~ '^[a-z][a-z0-9_]{0,62}$'),
  trigger_value text check (length(trigger_value) <= 200),
  conditions jsonb not null default '[]',
  actions jsonb not null check (jsonb_typeof(actions) = 'array' and jsonb_array_length(actions) between 1 and 10),
  enabled boolean not null default true,
  owner_id uuid not null,
  last_daily date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
select core.tenant_table('auto.flow', true);

create table auto.flow_run (
  id bigint generated always as identity primary key,
  company_id uuid not null references core.company (id),
  flow_id uuid not null references auto.flow (id) on delete cascade,
  event_seq bigint,
  record_id text,
  ok boolean not null,
  detail jsonb,
  error text,
  ran_at timestamptz not null default now()
);
create index on auto.flow_run (flow_id, record_id, ran_at desc);
alter table auto.flow_run enable row level security;
create policy tenant on auto.flow_run to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on auto.flow_run to erp4_app;

create table core.notification (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  user_id uuid not null references core.app_user (id),
  text text not null check (length(text) <= 1000),
  form text,
  record_id text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index on core.notification (user_id, created_at desc);
select core.tenant_table('core.notification');

-- The worker has no user session: these functions give it exactly what it needs.
create table auto.flow_cursor (id int primary key default 1 check (id = 1), seq bigint not null default 0);
insert into auto.flow_cursor (seq) select coalesce(max(seq), 0) from audit.command_log;

create or replace function auto.next_events(p_limit int)
returns table (seq bigint, company_id uuid, command text, entity text, record_id text, after jsonb, principal_type text)
language sql security definer set search_path = auto, audit, pg_temp as $$
  select l.seq, l.company_id, l.command, l.entity, l.record_id, l.after, l.principal_type
    from audit.command_log l
   where l.seq > (select c.seq from auto.flow_cursor c)
     and l.company_id in (select f.company_id from auto.flow f where f.enabled and f.trigger in ('created', 'updated', 'field_equals'))
   order by l.seq limit p_limit;
$$;
create or replace function auto.advance_cursor(p_seq bigint)
returns void language sql security definer set search_path = auto, pg_temp as $$
  update auto.flow_cursor set seq = greatest(seq, p_seq);
$$;
-- With no event-driven flows anywhere, the cursor still moves, so enabling one later starts now.
create or replace function auto.skip_to_latest()
returns void language sql security definer set search_path = auto, audit, pg_temp as $$
  update auto.flow_cursor set seq = greatest(seq, coalesce((select max(seq) from audit.command_log), 0));
$$;
create or replace function auto.active_flows()
returns table (id uuid, company_id uuid, owner_id uuid, scope text, trigger text, last_daily date)
language sql security definer set search_path = auto, pg_temp as $$
  select f.id, f.company_id, f.owner_id, f.scope, f.trigger, f.last_daily from auto.flow f where f.enabled;
$$;
revoke all on function auto.next_events(int), auto.advance_cursor(bigint), auto.skip_to_latest(), auto.active_flows() from public;
grant execute on function auto.next_events(int), auto.advance_cursor(bigint), auto.skip_to_latest(), auto.active_flows() to erp4_app;
