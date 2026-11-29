-- 0064: "Forgot password" (29.11.2026). Anyone can ask for a link for an e-mail; a link is made only
-- for an active person, at most one every 2 minutes, and it replaces their unused links. The caller
-- learns nothing about whether the e-mail exists (the route answers the same either way).
create function core.auth_reset_self(p_email text, p_hash text, p_hours int) returns text
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare u core.app_user;
  begin
    select * into u from core.app_user where email = p_email::citext and status = 'active';
    if not found then return null; end if;
    -- A self-service link made in the last 2 minutes (its expiry tells when it was made).
    if exists (select 1 from core.auth_reset where user_id = u.id and created_by = u.id and used_at is null
                and expires_at > now() + make_interval(hours => least(greatest(p_hours, 1), 24)) - interval '2 minutes') then
      return null;
    end if;
    delete from core.auth_reset where user_id = u.id and used_at is null;
    insert into core.auth_reset (token_hash, user_id, created_by, expires_at)
      values (p_hash, u.id, u.id, now() + make_interval(hours => least(greatest(p_hours, 1), 24)));
    return u.email::text;
  end $$;
revoke all on function core.auth_reset_self(text, text, int) from public;
grant execute on function core.auth_reset_self(text, text, int) to erp4_app;
