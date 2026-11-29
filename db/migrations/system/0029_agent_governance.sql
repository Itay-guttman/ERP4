-- 0029: agent governance (Phase 6). Tokens without approval rights turn writes into approval
-- tasks a person decides; every write an agent makes is logged with how to undo it.

-- Sales orders can be cancelled while nothing was delivered (the undo of a drafted order).
alter table sales.so add column cancelled_at timestamptz, add column cancelled_by uuid, add column cancel_reason text;
grant update (cancelled_at, cancelled_by, cancel_reason) on sales.so to erp4_app;

-- 'direct': writes run (within the token's allow-list); 'approval': writes wait for a person.
alter table core.api_token add column write_mode text not null default 'direct'
  check (write_mode in ('direct', 'approval'));

drop function core.resolve_api_token(text);
create function core.resolve_api_token(p_hash text)
returns table (id uuid, user_id uuid, name text, company_ids uuid[], can_write boolean, commands text[], write_mode text)
language plpgsql security definer set search_path = core, pg_temp as $$
declare t core.api_token;
declare live uuid[];
begin
  select * into t from core.api_token x
   where x.token_hash = p_hash and x.revoked_at is null and (x.expires_at is null or x.expires_at > now());
  if not found then return; end if;
  select array_agg(distinct ur.company_id) into live
    from core.user_role ur join core.app_user u on u.id = ur.user_id
   where ur.user_id = t.user_id and u.status = 'active' and ur.company_id = any (t.company_ids);
  if live is null or cardinality(live) = 0 then return; end if;
  if t.last_used_at is null or t.last_used_at < now() - interval '1 minute' then
    update core.api_token set last_used_at = now() where core.api_token.id = t.id;
  end if;
  return query select t.id, t.user_id, t.name, live, t.can_write, t.commands, t.write_mode;
end $$;
revoke all on function core.resolve_api_token(text) from public;
grant execute on function core.resolve_api_token(text) to erp4_app;

create table core.approval_task (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  token_id uuid not null references core.api_token (id),
  token_name text not null,
  requested_for uuid not null references core.app_user (id),
  command text not null,
  input jsonb not null,
  idem_key text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'failed')),
  result jsonb,
  error text,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (token_id, idem_key)
);
select core.tenant_table('core.approval_task');

create table core.agent_action (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  token_id uuid not null references core.api_token (id),
  token_name text not null,
  command text not null,
  record_id text,
  undo_command text,
  undo_input jsonb,
  approval_task_id uuid references core.approval_task (id),
  undone_at timestamptz,
  undone_by uuid,
  created_at timestamptz not null default now()
);
create index on core.agent_action (company_id, created_at desc);
select core.tenant_table('core.agent_action');
