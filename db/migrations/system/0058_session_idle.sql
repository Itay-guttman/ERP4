-- 0058: a session left idle for 2 hours ends (an unlocked computer in the office), on top of the
-- 12-hour limit (29.11.2026). "Idle" is no request at all: the app keeps the session alive while
-- it is open and used.
create or replace function core.auth_session_resolve(p_hash text)
  returns table (session_id uuid, user_id uuid, company_ids uuid[])
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare s core.auth_session;
  begin
    select * into s from core.auth_session x
     where x.token_hash = p_hash and x.revoked_at is null and x.expires_at > now()
       and x.last_seen_at > now() - interval '2 hours';
    if not found then return; end if;
    if not exists (select 1 from core.app_user u where u.id = s.user_id and u.status = 'active') then
      return;
    end if;
    if s.last_seen_at < now() - interval '5 minutes' then
      update core.auth_session set last_seen_at = now() where id = s.id;
    end if;
    return query select s.id, s.user_id,
      coalesce((select array_agg(c.id order by c.code) from core.company c
                 where exists (select 1 from core.user_role ur where ur.user_id = s.user_id and ur.company_id = c.id)),
               '{}'::uuid[]);
  end $$;
