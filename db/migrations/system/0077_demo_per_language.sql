-- 0077: the demo company speaks the language of the screen. A demo company's sample data is
-- written once, in one language (core.company.demo), so someone who switches the app to the other
-- language gets a second demo company of their own in that language, and the app moves them there.
-- Only for someone who already has a demo company; never more than one per language.

create function core.demo_for_lang(p_user uuid, p_lang text)
  returns table (company_id uuid, created boolean)
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare v_company uuid; v_owner uuid; v_he boolean := p_lang = 'he';
  begin
    if p_user is distinct from core.current_principal_id() then
      raise exception 'demo: only for yourself';
    end if;
    if p_lang is null or p_lang not in ('he', 'en') then raise exception 'demo: language is he or en'; end if;
    -- One at a time per person, so two tabs switching together make one company, not two.
    perform pg_advisory_xact_lock(hashtextextended('demo_for_lang:' || p_user::text, 0));
    select c.id into v_company
      from core.user_role ur join core.company c on c.id = ur.company_id
     where ur.user_id = p_user and c.demo = p_lang
     order by c.created_at limit 1;
    if v_company is not null then
      return query select v_company, false;
      return;
    end if;
    if not exists (
      select 1 from core.user_role ur join core.company c on c.id = ur.company_id
       where ur.user_id = p_user and c.demo is not null
    ) then
      raise exception 'demo: no demo company';
    end if;
    select r.id into v_owner from core.role r where r.key = 'owner';
    insert into core.company (code, name_he, name_en, country, functional_currency, demo)
    values ('DEMO-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
            'חברת הדגמה', 'Demo Company',
            case when v_he then 'IL' else 'US' end, case when v_he then 'ILS' else 'USD' end, p_lang)
    returning id into v_company;
    insert into core.user_role (user_id, role_id, company_id) values (p_user, v_owner, v_company);
    return query select v_company, true;
  end $$;

revoke all on function core.demo_for_lang(uuid, text) from public;
grant execute on function core.demo_for_lang(uuid, text) to erp4_app;
