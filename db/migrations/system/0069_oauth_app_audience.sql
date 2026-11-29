-- 0069: OAuth tokens for ERP4 apps. Until now every OAuth token was for /mcp only (0052). An app
-- an owner installed in the company (ui.app_install) needs the REST API: when a person approves
-- such an app (its sign-in address matches where the company installed it, and it asks for the
-- API resource), the grant and its tokens get the 'api' audience. Every other client stays 'mcp'.
alter table core.oauth_grant
  add column audience text not null default 'mcp' check (audience in ('api', 'mcp'));

drop function core.oauth_grant_create(text, uuid, uuid[], boolean, text, text);
create function core.oauth_grant_create(p_client text, p_user uuid, p_companies uuid[], p_write boolean,
                                        p_mode text, p_refresh text, p_audience text)
  returns uuid
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    insert into core.oauth_grant (client_id, user_id, company_ids, can_write, write_mode, refresh_hash, refresh_expires_at, audience)
    values (p_client, p_user, p_companies, p_write, p_mode, p_refresh, now() + interval '60 days', p_audience)
    returning id
  $$;

create or replace function core.oauth_grant_set_token(p_grant uuid, p_token uuid) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.api_token
       set grant_id = p_grant, audience = (select audience from core.oauth_grant where id = p_grant)
     where id = p_token;
    update core.oauth_grant set current_token_id = p_token where id = p_grant;
  $$;

create or replace function core.oauth_grant_rotate(p_id uuid, p_old_refresh text, p_token uuid, p_refresh text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare g core.oauth_grant;
  begin
    select * into g from core.oauth_grant where id = p_id for update;
    if not found or g.revoked_at is not null or g.refresh_hash is distinct from p_old_refresh
       or g.refresh_expires_at <= now() then
      update core.api_token set revoked_at = now() where id = p_token;
      return false;
    end if;
    update core.api_token set grant_id = p_id, audience = g.audience where id = p_token;
    update core.oauth_grant set current_token_id = p_token, refresh_hash = p_refresh, prev_refresh_hash = p_old_refresh,
           refresh_expires_at = now() + interval '60 days' where id = p_id;
    update core.api_token set expires_at = least(coalesce(expires_at, now()), now())
     where id = g.current_token_id and id <> p_token;
    return true;
  end $$;

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'core' and p.proname in ('oauth_grant_create', 'oauth_grant_set_token', 'oauth_grant_rotate')
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to erp4_app', f);
  end loop;
end $$;
