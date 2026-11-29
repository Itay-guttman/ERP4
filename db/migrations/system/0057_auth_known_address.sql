-- 0057: an address the person logged in from lately still gets in when their e-mail is under
-- attack from elsewhere; "log out everywhere" needs a live session (29.11.2026).
create function core.auth_known_address(p_email text, p_ip text) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select exists (select 1 from core.login_attempt
                    where email = p_email::citext and ip = p_ip and ok and at > now() - interval '30 days')
  $$;

create or replace function core.auth_session_revoke_all(p_hash text) returns int
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    with me as (select user_id from core.auth_session
                 where token_hash = p_hash and revoked_at is null and expires_at > now()),
         done as (
           update core.auth_session s set revoked_at = now()
             from me where s.user_id = me.user_id and s.revoked_at is null
           returning 1)
    select count(*)::int from done
  $$;

revoke all on function core.auth_known_address(text, text) from public;
grant execute on function core.auth_known_address(text, text) to erp4_app;
