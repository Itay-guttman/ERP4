-- 0003: command idempotency, append-only hash-chained audit log, transactional outbox.

create table core.idempotency_key (
  principal_id uuid not null,
  key text not null,
  command text not null,
  request_hash text not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (principal_id, key)
);
alter table core.idempotency_key enable row level security;
create policy idempotency_own on core.idempotency_key
  using (principal_id = core.current_principal_id())
  with check (principal_id = core.current_principal_id());
grant select, insert, update on core.idempotency_key to erp4_app;

create table audit.command_log (
  seq bigint generated always as identity primary key,
  id uuid not null unique,
  ts timestamptz not null,
  principal_type text not null check (principal_type in ('user', 'agent', 'service')),
  principal_id uuid not null,
  on_behalf_of uuid,
  company_id uuid,
  command text not null,
  entity text,
  record_id text,
  payload_hash text not null,
  before jsonb,
  after jsonb,
  correlation_id uuid,
  ai_provider text,
  ai_model text,
  prompt_ref text,
  prev_hash text not null,
  row_hash text not null
);

-- Append-only: no UPDATE or DELETE, for anyone, while the trigger is enabled.
create or replace function audit.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% is append-only', tg_table_schema, tg_table_name;
end $$;
create trigger command_log_append_only before update or delete on audit.command_log
  for each row execute function audit.forbid_change();

-- Readers see only their companies' rows; writers can only write as themselves.
alter table audit.command_log enable row level security;
create policy command_log_read on audit.command_log for select
  using (company_id = any (core.current_company_ids()));
create policy command_log_write on audit.command_log for insert
  with check (
    principal_id = core.current_principal_id()
    and (company_id is null or company_id = any (core.current_company_ids()))
  );
create trigger command_log_no_truncate before truncate on audit.command_log
  for each statement execute function audit.forbid_change();

-- Chain head: one row, locked FOR UPDATE by each append, so the chain cannot fork
-- and no writer needs to read other companies' log rows.
create table audit.chain_head (
  id int primary key check (id = 1),
  row_hash text not null
);
insert into audit.chain_head (id, row_hash) values (1, repeat('0', 64));
create trigger chain_head_no_delete before delete on audit.chain_head
  for each row execute function audit.forbid_change();
create trigger chain_head_no_truncate before truncate on audit.chain_head
  for each statement execute function audit.forbid_change();

grant usage on schema audit to erp4_app;
grant select, insert on audit.command_log to erp4_app;
grant select, update on audit.chain_head to erp4_app;

create table outbox.event (
  id bigint generated always as identity primary key,
  ts timestamptz not null default now(),
  company_id uuid,
  type text not null,
  payload jsonb not null,
  correlation_id uuid,
  delivered_at timestamptz
);
grant usage on schema outbox to erp4_app;
grant insert on outbox.event to erp4_app;
