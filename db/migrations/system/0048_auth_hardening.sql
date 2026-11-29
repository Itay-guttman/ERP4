-- 0048: login hardening after review (29.11.2026).
-- B1: login settings belong to the installation, not to the owner of any one company. An
--     installation admin is a flag on the person; it starts with people who own every company.
-- B1: a provider whose identity settings change forgets the identities it linked.
-- B2: a set-password link needs ownership of every company the person belongs to.
-- M1: the OIDC round trip is bound to the browser that started it.
alter table core.app_user add column install_admin boolean not null default false;
update core.app_user u set install_admin = true
 where exists (select 1 from core.company)
   and not exists (
     select 1 from core.company c
      where not exists (select 1 from core.user_role ur join core.role r on r.id = ur.role_id
                         where ur.user_id = u.id and ur.company_id = c.id and r.key = 'owner'));

alter table core.auth_flow add column browser text not null default '';

revoke create on schema public from public;

create or replace function core.auth_is_owner(p_actor uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select coalesce((select install_admin from core.app_user where id = p_actor and status = 'active'), false)
  $$;

create or replace function core.auth_provider_save(p_actor uuid, p_id uuid, p_kind text, p_label text, p_issuer text,
  p_client_id text, p_secret_sealed text, p_tenant text, p_domains text[], p_enabled boolean)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare v_id uuid; v_old core.auth_provider;
  begin
    if not core.auth_is_owner(p_actor) then raise exception 'only an owner manages login'; end if;
    if p_id is null then
      if p_secret_sealed is null then raise exception 'the client secret is required'; end if;
      insert into core.auth_provider (kind, label, issuer, client_id, client_secret_sealed, tenant, domains, enabled, created_by)
      values (p_kind, p_label, p_issuer, p_client_id, p_secret_sealed, p_tenant, coalesce(p_domains, '{}'), p_enabled, p_actor)
      returning id into v_id;
    else
      select * into v_old from core.auth_provider where id = p_id for update;
      if not found then raise exception 'login provider not found'; end if;
      -- Another identity provider behind the same row must not inherit its people.
      if v_old.kind is distinct from p_kind or v_old.issuer is distinct from p_issuer
         or v_old.client_id is distinct from p_client_id or v_old.tenant is distinct from p_tenant then
        delete from core.user_identity where provider_id = p_id;
      end if;
      update core.auth_provider set kind = p_kind, label = p_label, issuer = p_issuer, client_id = p_client_id,
             client_secret_sealed = coalesce(p_secret_sealed, client_secret_sealed), tenant = p_tenant,
             domains = coalesce(p_domains, '{}'), enabled = p_enabled
       where id = p_id returning id into v_id;
    end if;
    return v_id;
  end $$;

create or replace function core.auth_reset_create(p_actor uuid, p_user uuid, p_hash text, p_hours int) returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    -- An installation admin, or the owner of every company the person belongs to.
    if not core.auth_is_owner(p_actor) and (
      not exists (select 1 from core.user_role where user_id = p_user)
      or exists (
        select 1 from core.user_role theirs
         where theirs.user_id = p_user
           and not exists (select 1 from core.user_role mine join core.role r on r.id = mine.role_id
                            where mine.user_id = p_actor and mine.company_id = theirs.company_id and r.key = 'owner'))
    ) then raise exception 'only an owner of every company the person belongs to sends a set-password link'; end if;
    delete from core.auth_reset where user_id = p_user and used_at is null;
    insert into core.auth_reset (token_hash, user_id, created_by, expires_at)
    values (p_hash, p_user, p_actor, now() + make_interval(hours => p_hours));
    -- The person hears about it, in each of their companies.
    insert into core.notification (company_id, user_id, text)
    select distinct ur.company_id, p_user, 'נוצר קישור להגדרת סיסמה לחשבון שלך. אם לא ביקשת, פנה לבעל החברה.'
      from core.user_role ur where ur.user_id = p_user;
  end $$;

drop function core.auth_flow_put(text, uuid, text, text, text);
create function core.auth_flow_put(p_state text, p_provider uuid, p_verifier text, p_nonce text, p_return text, p_browser text) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    delete from core.auth_flow where expires_at < now();
    insert into core.auth_flow (state, provider_id, verifier, nonce, return_to, expires_at, browser)
    values (p_state, p_provider, p_verifier, p_nonce, p_return, now() + interval '10 minutes', p_browser);
  $$;

drop function core.auth_flow_take(text);
create function core.auth_flow_take(p_state text, p_browser text)
  returns table (provider_id uuid, verifier text, nonce text, return_to text)
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    delete from core.auth_flow where state = p_state and expires_at > now() and browser = p_browser and p_browser <> ''
    returning provider_id, verifier, nonce, return_to
  $$;

-- The companies of a session, ordered by code (the web opens the first).
create or replace function core.auth_session_resolve(p_hash text)
  returns table (session_id uuid, user_id uuid, company_ids uuid[])
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare s core.auth_session;
  begin
    select * into s from core.auth_session x
     where x.token_hash = p_hash and x.revoked_at is null and x.expires_at > now();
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

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'core' and p.proname like 'auth\_%'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to erp4_app', f);
    execute format('alter function %s set search_path = pg_catalog, core, public, pg_temp', f);
  end loop;
end $$;
