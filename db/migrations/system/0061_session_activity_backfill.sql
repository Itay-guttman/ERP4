-- 0061 (29.11.2026):
-- 1. Only the person's own activity keeps a session alive: background polling (the notification
--    bell) reads the session without moving last_seen_at, so an open, unattended tab still ends
--    after 2 idle hours.
-- 2. Approval tasks queued before 0060 by an OAuth token get their connection, so a retry after a
--    refresh finds them (rows that would collide, duplicates of the old bug, keep their token key).
create or replace function core.auth_session_resolve(p_hash text, p_touch boolean)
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
    if p_touch and s.last_seen_at < now() - interval '5 minutes' then
      update core.auth_session set last_seen_at = now() where id = s.id;
    end if;
    return query select s.id, s.user_id,
      coalesce((select array_agg(c.id order by c.code) from core.company c
                 where exists (select 1 from core.user_role ur where ur.user_id = s.user_id and ur.company_id = c.id)),
               '{}'::uuid[]);
  end $$;
revoke all on function core.auth_session_resolve(text, boolean) from public;
grant execute on function core.auth_session_resolve(text, boolean) to erp4_app;

update core.approval_task a set grant_id = t.grant_id
  from core.api_token t
 where t.id = a.token_id and t.grant_id is not null and a.grant_id is null
   and not exists (select 1 from core.approval_task b
                    where b.id <> a.id and b.idem_key = a.idem_key
                      and coalesce(b.grant_id, b.token_id) = t.grant_id)
   and a.id = (select min(c.id::text)::uuid from core.approval_task c
                join core.api_token ct on ct.id = c.token_id
               where ct.grant_id = t.grant_id and c.idem_key = a.idem_key and c.grant_id is null);
