-- 0056: login lockout per e-mail and address, and "log out everywhere" (29.11.2026).
-- Before, 5 wrong passwords for an e-mail from anywhere locked its owner out for 15 minutes:
-- anyone could lock out anyone. Now the tight limit is per (e-mail, address); an e-mail's total
-- across all addresses has a much higher limit.
drop function core.auth_failures(text, text);
create function core.auth_failures(p_email text, p_ip text)
  returns table (by_email int, by_ip int, by_pair int)
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select (select count(*)::int from core.login_attempt
             where email = p_email::citext and not ok and at > now() - interval '15 minutes'),
           (select count(*)::int from core.login_attempt
             where ip = p_ip and not ok and at > now() - interval '15 minutes'),
           (select count(*)::int from core.login_attempt
             where email = p_email::citext and ip = p_ip and not ok and at > now() - interval '15 minutes')
  $$;

-- Every session of the person who owns this session ends (lost laptop, shared computer).
create function core.auth_session_revoke_all(p_hash text) returns int
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    with me as (select user_id from core.auth_session where token_hash = p_hash and revoked_at is null),
         done as (
           update core.auth_session s set revoked_at = now()
             from me where s.user_id = me.user_id and s.revoked_at is null
           returning 1)
    select count(*)::int from done
  $$;

revoke all on function core.auth_failures(text, text) from public;
grant execute on function core.auth_failures(text, text) to erp4_app;
revoke all on function core.auth_session_revoke_all(text) from public;
grant execute on function core.auth_session_revoke_all(text) to erp4_app;
