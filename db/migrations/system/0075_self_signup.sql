-- 0075: anyone may open an account (when the installation allows it: ERP4_OPEN_SIGNUP=1).
-- A verified Google or Microsoft identity that matches no one gets a new person who owns only a
-- fresh demo company of their own; from there they create their own company. Nobody is added to
-- an existing company this way: that still takes an owner's invitation.

-- The demo company is called "Demo Company" (no Ltd or Inc: it is not a legal entity).
update core.company set name_en = 'Demo Company', name_he = 'חברת הדגמה'
 where demo is not null and name_en in ('Demo Company Ltd', 'Demo Company Inc.');

-- A new person with a demo company of their own. Returns null when the e-mail already belongs to
-- someone (they log in as that person instead; never a second account on the same address).
create function core.signup_self(p_provider uuid, p_subject text, p_email text, p_name text, p_lang text)
  returns table (user_id uuid, company_id uuid)
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare v_user uuid; v_company uuid; v_owner uuid; v_he boolean := p_lang = 'he';
  begin
    if p_email is null or p_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' or p_subject is null or p_subject = '' then
      raise exception 'signup: a verified e-mail and identity are required';
    end if;
    if exists (select 1 from core.app_user u where u.email = p_email::citext) then return; end if;
    if exists (select 1 from core.user_identity i where i.provider_id = p_provider and i.subject = p_subject) then
      return;
    end if;
    select r.id into v_owner from core.role r where r.key = 'owner';
    if v_owner is null then raise exception 'signup: the owner role is missing (run setup first)'; end if;
    insert into core.app_user (email, display_name, locale)
    values (p_email, left(coalesce(nullif(trim(p_name), ''), split_part(p_email, '@', 1)), 120),
            case when v_he then 'he' else 'en' end)
    returning id into v_user;
    insert into core.user_identity (provider_id, subject, user_id, email)
    values (p_provider, p_subject, v_user, p_email);
    insert into core.company (code, name_he, name_en, country, functional_currency, demo)
    values ('DEMO-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)),
            'חברת הדגמה', 'Demo Company',
            case when v_he then 'IL' else 'US' end, case when v_he then 'ILS' else 'USD' end,
            case when v_he then 'he' else 'en' end)
    returning id into v_company;
    insert into core.user_role (user_id, role_id, company_id) values (v_user, v_owner, v_company);
    return query select v_user, v_company;
  end $$;

-- A person's own new (real) company, owned by them. Up to five per person; more takes setup.
create function core.company_create_self(p_user uuid, p_name text, p_country text, p_currency text, p_vat text)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare v_company uuid; v_owner uuid; v_code text;
  begin
    if p_user is distinct from core.current_principal_id() then
      raise exception 'company: only for yourself';
    end if;
    if not exists (select 1 from core.app_user where id = p_user and status = 'active') then
      raise exception 'company: unknown person';
    end if;
    if trim(coalesce(p_name, '')) = '' or length(p_name) > 120 then raise exception 'company: a name is required'; end if;
    if p_country !~ '^[A-Z]{2}$' or p_currency !~ '^[A-Z]{3}$' then raise exception 'company: country and currency'; end if;
    if (select count(*) from core.user_role ur join core.role r on r.id = ur.role_id join core.company c on c.id = ur.company_id
         where ur.user_id = p_user and r.key = 'owner' and c.demo is null) >= 5 then
      raise exception 'company: up to five companies per person';
    end if;
    select r.id into v_owner from core.role r where r.key = 'owner';
    v_code := left(coalesce(nullif(regexp_replace(upper(p_name), '[^A-Z0-9]+', '-', 'g'), '-'), 'CO'), 20)
              || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    insert into core.company (code, name_he, name_en, country, functional_currency, vat_id, legal_id)
    values (v_code, trim(p_name), trim(p_name), p_country, p_currency, nullif(trim(p_vat), ''), nullif(trim(p_vat), ''))
    returning id into v_company;
    insert into core.user_role (user_id, role_id, company_id) values (p_user, v_owner, v_company);
    return v_company;
  end $$;

revoke all on function core.signup_self(uuid, text, text, text, text) from public;
revoke all on function core.company_create_self(uuid, text, text, text, text) from public;
grant execute on function core.signup_self(uuid, text, text, text, text) to erp4_app;
grant execute on function core.company_create_self(uuid, text, text, text, text) to erp4_app;
