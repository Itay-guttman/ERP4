-- 0070: the demo company's load always finishes (review of 0068).
-- - demo_loaded_at is set only when the load completed; a load that started more than ten minutes
--   ago without finishing (the server stopped) can be claimed again.
-- - The dates and the person the load runs as are fixed at the first claim (demo_anchor,
--   demo_loader), so a retry on another day, or opened by another member, replays the same
--   commands by idempotency key instead of conflicting with them.
-- - The anchor's year gets its 12 periods, so a demo first opened in a later year can post.
alter table core.company
  add column demo_anchor date,
  add column demo_loader uuid references core.app_user (id),
  add column demo_started_at timestamptz;

drop function core.demo_claim(uuid);
create function core.demo_claim(p_company uuid, p_user uuid)
  returns table (lang text, anchor date, loader uuid)
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare r record;
  begin
    if not p_company = any (core.current_company_ids()) then return; end if;
    update core.company c
       set demo_started_at = now(),
           demo_anchor = coalesce(c.demo_anchor, current_date),
           -- The first loader, while they still belong to the company.
           demo_loader = case
             when c.demo_loader is not null and exists (
               select 1 from core.user_role ur where ur.user_id = c.demo_loader and ur.company_id = c.id)
             then c.demo_loader else p_user end
     where c.id = p_company and c.demo is not null and c.demo_loaded_at is null
       and (c.demo_started_at is null or c.demo_started_at < now() - interval '10 minutes')
    returning c.demo, c.demo_anchor, c.demo_loader into r;
    if not found then return; end if;
    for m in 1..12 loop
      insert into ledger.period (company_id, starts_on, ends_on)
      values (p_company, make_date(extract(year from r.demo_anchor)::int, m, 1),
              (make_date(extract(year from r.demo_anchor)::int, m, 1) + interval '1 month' - interval '1 day')::date)
      on conflict (company_id, starts_on) do nothing;
    end loop;
    lang := r.demo; anchor := r.demo_anchor; loader := r.demo_loader;
    return next;
  end $$;

create or replace function core.demo_release(p_company uuid) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.company set demo_started_at = null
     where id = p_company and demo is not null and demo_loaded_at is null
       and p_company = any (core.current_company_ids())
  $$;

create function core.demo_done(p_company uuid) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.company set demo_loaded_at = now(), demo_started_at = null
     where id = p_company and demo is not null and p_company = any (core.current_company_ids())
  $$;
