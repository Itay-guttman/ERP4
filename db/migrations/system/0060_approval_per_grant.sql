-- 0060: one approval task per request across token refreshes (29.11.2026). An AI app connected
-- over OAuth gets a new access token on every refresh; a retry with the same idempotency key
-- after a refresh found no task (the key was per token) and queued a second one. Now the key is
-- per connection (grant) when there is one, per token otherwise.
alter table core.approval_task add column grant_id uuid;
alter table core.approval_task drop constraint approval_task_token_id_idem_key_key;
create unique index approval_task_requester_key on core.approval_task ((coalesce(grant_id, token_id)), idem_key);

drop function core.resolve_api_token(text);
create function core.resolve_api_token(p_hash text)
returns table (id uuid, user_id uuid, name text, company_ids uuid[], can_write boolean, commands text[], write_mode text, audience text, grant_id uuid)
language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
declare t core.api_token;
declare live uuid[];
begin
  select * into t from core.api_token x
   where x.token_hash = p_hash and x.revoked_at is null and (x.expires_at is null or x.expires_at > now());
  if not found then return; end if;
  -- A token of an ended connection never works, whatever its own expiry says.
  if t.grant_id is not null and exists (select 1 from core.oauth_grant g where g.id = t.grant_id and g.revoked_at is not null) then
    return;
  end if;
  select array_agg(distinct ur.company_id) into live
    from core.user_role ur join core.app_user u on u.id = ur.user_id
   where ur.user_id = t.user_id and u.status = 'active' and ur.company_id = any (t.company_ids);
  if live is null or cardinality(live) = 0 then return; end if;
  if t.last_used_at is null or t.last_used_at < now() - interval '1 minute' then
    update core.api_token set last_used_at = now() where core.api_token.id = t.id;
  end if;
  return query select t.id, t.user_id, t.name, live, t.can_write, t.commands, t.write_mode, t.audience, t.grant_id;
end $$;
revoke all on function core.resolve_api_token(text) from public;
grant execute on function core.resolve_api_token(text) to erp4_app;
