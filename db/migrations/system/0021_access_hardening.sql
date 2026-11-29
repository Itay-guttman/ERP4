-- 0021: hardening from the security review of tokens, automations and module foundations.

-- Tokens reach only companies the user still belongs to, and only while the user is active.
-- last_used_at is written at most once a minute (no hot-row contention under MCP load).
create or replace function core.resolve_api_token(p_hash text)
returns table (id uuid, user_id uuid, name text, company_ids uuid[], can_write boolean, commands text[])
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
  return query select t.id, t.user_id, t.name, live, t.can_write, t.commands;
end $$;

-- A rule runs as the person who last set what it does: changing its command, input or trigger
-- makes the editor its owner (no one can make a rule run with someone else's rights).
create or replace function auto.rule_owner() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and (new.command, new.input_json, new.trigger) is distinct from (old.command, old.input_json, old.trigger) then
    new.created_by := coalesce(core.current_principal_id(), new.created_by);
  end if;
  return new;
end $$;
create trigger rule_owner before update on auto.rule for each row execute function auto.rule_owner();

-- Daily rules run only while their owner is active and still in the company; run_on comes from
-- the database clock so the idempotency key and the once-a-day index agree.
drop function auto.due_daily_rules();
create function auto.due_daily_rules()
returns table (id uuid, company_id uuid, created_by uuid, run_on date)
language sql security definer set search_path = auto, core, pg_temp as $$
  select r.id, r.company_id, r.created_by, current_date from auto.rule r
   where r.enabled and r.trigger = 'daily'
     and exists (select 1 from core.user_role ur join core.app_user u on u.id = ur.user_id
                  where ur.user_id = r.created_by and ur.company_id = r.company_id and u.status = 'active')
     and not exists (select 1 from auto.run x where x.rule_id = r.id and x.trigger = 'daily' and x.run_on = current_date);
$$;
revoke all on function auto.due_daily_rules() from public;
grant execute on function auto.due_daily_rules() to erp4_app;

-- A category's life and accounts are fixed once its assets have depreciated.
create or replace function fa.guard_category() returns trigger language plpgsql as $$
begin
  if (old.useful_life_months, old.asset_account_id, old.accumulated_account_id, old.expense_account_id)
     is distinct from (new.useful_life_months, new.asset_account_id, new.accumulated_account_id, new.expense_account_id)
     and exists (select 1 from fa.depreciation d join fa.asset a on a.id = d.asset_id where a.category_id = old.id) then
    raise exception 'life and accounts are fixed once the category''s assets have depreciated';
  end if;
  return new;
end $$;
create trigger category_guard before update on fa.category for each row execute function fa.guard_category();

-- Import costs: lock the file so a cost cannot slip in while its landed cost is being applied.
create or replace function imp.guard_cost() returns trigger language plpgsql as $$
begin
  perform 1 from imp.import_file f where f.id = coalesce(new.import_file_id, old.import_file_id) for share;
  if exists (select 1 from imp.import_file f where f.id = coalesce(new.import_file_id, old.import_file_id) and f.landed_cost_id is not null) then
    raise exception 'landed cost was already applied for this import file';
  end if;
  return coalesce(new, old);
end $$;
