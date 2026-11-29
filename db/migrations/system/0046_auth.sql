-- 0046: login (29.11.2026). Email and password, Google, Microsoft and any OpenID Connect SSO
-- (Okta, Entra ID, Google Workspace, Auth0, Keycloak, JumpCloud...). Server-side sessions behind
-- an HttpOnly cookie. Nobody signs up alone: a person must already be a user (invited) before
-- any method logs them in. The tables hold secrets (password hashes, session hashes, sealed
-- client secrets), so erp4_app has no access to them: only these security-definer functions.

create table core.user_credential (
  user_id uuid primary key references core.app_user (id),
  password_hash text not null,
  updated_at timestamptz not null default now()
);

create table core.auth_provider (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('google', 'microsoft', 'oidc')),
  label text not null check (length(label) between 1 and 80),
  issuer text not null check (issuer ~ '^https://[^[:space:]]+$' and length(issuer) <= 300),
  client_id text not null check (length(client_id) between 1 and 300),
  client_secret_sealed text not null,
  -- Microsoft: the directory (tenant id or domain), or organizations / common.
  tenant text check (length(tenant) <= 100),
  -- Only these e-mail domains may log in with this provider (empty: any invited user).
  domains text[] not null default '{}' check (cardinality(domains) <= 50),
  enabled boolean not null default true,
  created_by uuid not null references core.app_user (id),
  created_at timestamptz not null default now()
);

create table core.user_identity (
  provider_id uuid not null references core.auth_provider (id) on delete cascade,
  subject text not null check (length(subject) <= 300),
  user_id uuid not null references core.app_user (id),
  email citext,
  created_at timestamptz not null default now(),
  primary key (provider_id, subject)
);

create table core.auth_flow (
  state text primary key check (length(state) between 20 and 100),
  provider_id uuid not null references core.auth_provider (id) on delete cascade,
  verifier text not null,
  nonce text not null,
  return_to text not null default '/',
  expires_at timestamptz not null
);

create table core.auth_session (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  user_id uuid not null references core.app_user (id),
  method text not null check (method in ('password', 'google', 'microsoft', 'oidc')),
  ip text,
  user_agent text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index on core.auth_session (user_id);

create table core.login_attempt (
  id bigserial primary key,
  email citext,
  ip text,
  ok boolean not null,
  at timestamptz not null default now()
);
create index on core.login_attempt (email, at);
create index on core.login_attempt (ip, at);

create table core.auth_reset (
  token_hash text primary key,
  user_id uuid not null references core.app_user (id),
  created_by uuid references core.app_user (id),
  expires_at timestamptz not null,
  used_at timestamptz
);

revoke all on core.user_credential, core.auth_provider, core.user_identity, core.auth_flow,
  core.auth_session, core.login_attempt, core.auth_reset from public, erp4_app;

-- ---- Password ----
create function core.auth_password_lookup(p_email text)
  returns table (user_id uuid, password_hash text, active boolean)
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select u.id, c.password_hash, u.status = 'active'
      from core.app_user u left join core.user_credential c on c.user_id = u.id
     where u.email = p_email::citext
  $$;

create function core.auth_set_password(p_user uuid, p_hash text) returns void
  language sql security definer set search_path = core, public, pg_temp as $$
    insert into core.user_credential (user_id, password_hash) values (p_user, p_hash)
    on conflict (user_id) do update set password_hash = excluded.password_hash, updated_at = now();
    -- A new password ends every open session of that person.
    update core.auth_session set revoked_at = now() where user_id = p_user and revoked_at is null;
  $$;

create function core.auth_attempt(p_email text, p_ip text, p_ok boolean) returns void
  language sql security definer set search_path = core, public, pg_temp as $$
    insert into core.login_attempt (email, ip, ok) values (nullif(p_email, '')::citext, p_ip, p_ok);
    delete from core.login_attempt where at < now() - interval '30 days';
  $$;

-- Failed attempts in the last 15 minutes for this e-mail and from this address.
create function core.auth_failures(p_email text, p_ip text)
  returns table (by_email int, by_ip int)
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select (select count(*)::int from core.login_attempt
             where email = p_email::citext and not ok and at > now() - interval '15 minutes'),
           (select count(*)::int from core.login_attempt
             where ip = p_ip and not ok and at > now() - interval '15 minutes')
  $$;

-- ---- Sessions ----
create function core.auth_session_create(p_hash text, p_user uuid, p_method text, p_ip text, p_ua text, p_hours int)
  returns uuid
  language plpgsql security definer set search_path = core, public, pg_temp as $$
  declare v_id uuid;
  begin
    if not exists (select 1 from core.app_user where id = p_user and status = 'active') then
      raise exception 'user is not active';
    end if;
    insert into core.auth_session (token_hash, user_id, method, ip, user_agent, expires_at)
    values (p_hash, p_user, p_method, left(p_ip, 100), left(p_ua, 300), now() + make_interval(hours => p_hours))
    returning id into v_id;
    return v_id;
  end $$;

-- The person behind a session cookie, with the companies they belong to (or nothing).
create function core.auth_session_resolve(p_hash text)
  returns table (session_id uuid, user_id uuid, company_ids uuid[])
  language plpgsql security definer set search_path = core, public, pg_temp as $$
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
      coalesce((select array_agg(distinct ur.company_id) from core.user_role ur where ur.user_id = s.user_id), '{}'::uuid[]);
  end $$;

create function core.auth_session_revoke(p_hash text) returns void
  language sql security definer set search_path = core, public, pg_temp as $$
    update core.auth_session set revoked_at = now() where token_hash = p_hash and revoked_at is null;
  $$;

-- ---- Providers ----
create function core.auth_providers_public()
  returns table (id uuid, kind text, label text, sso boolean)
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select id, kind, label, cardinality(domains) > 0 from core.auth_provider where enabled order by kind, label
  $$;

create function core.auth_provider_get(p_id uuid)
  returns table (id uuid, kind text, label text, issuer text, client_id text, client_secret_sealed text, tenant text, domains text[])
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select id, kind, label, issuer, client_id, client_secret_sealed, tenant, domains
      from core.auth_provider where id = p_id and enabled
  $$;

-- SSO by e-mail: the enabled provider that owns the e-mail's domain.
create function core.auth_provider_for_domain(p_domain text) returns uuid
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select id from core.auth_provider where enabled and lower(p_domain) = any (domains) order by created_at limit 1
  $$;

-- Login settings are for the installation: owners of a company manage them.
create function core.auth_is_owner(p_actor uuid) returns boolean
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select exists (select 1 from core.user_role ur join core.role r on r.id = ur.role_id
                    where ur.user_id = p_actor and r.key = 'owner')
  $$;

create function core.auth_provider_list(p_actor uuid)
  returns table (id uuid, kind text, label text, issuer text, client_id text, tenant text, domains text[], enabled boolean, created_at timestamptz)
  language plpgsql stable security definer set search_path = core, public, pg_temp as $$
  begin
    if not core.auth_is_owner(p_actor) then raise exception 'only an owner manages login'; end if;
    return query select p.id, p.kind, p.label, p.issuer, p.client_id, p.tenant, p.domains, p.enabled, p.created_at
                   from core.auth_provider p order by p.created_at;
  end $$;

create function core.auth_provider_save(p_actor uuid, p_id uuid, p_kind text, p_label text, p_issuer text,
  p_client_id text, p_secret_sealed text, p_tenant text, p_domains text[], p_enabled boolean)
  returns uuid
  language plpgsql security definer set search_path = core, public, pg_temp as $$
  declare v_id uuid;
  begin
    if not core.auth_is_owner(p_actor) then raise exception 'only an owner manages login'; end if;
    if p_id is null then
      if p_secret_sealed is null then raise exception 'the client secret is required'; end if;
      insert into core.auth_provider (kind, label, issuer, client_id, client_secret_sealed, tenant, domains, enabled, created_by)
      values (p_kind, p_label, p_issuer, p_client_id, p_secret_sealed, p_tenant, coalesce(p_domains, '{}'), p_enabled, p_actor)
      returning id into v_id;
    else
      update core.auth_provider set kind = p_kind, label = p_label, issuer = p_issuer, client_id = p_client_id,
             client_secret_sealed = coalesce(p_secret_sealed, client_secret_sealed), tenant = p_tenant,
             domains = coalesce(p_domains, '{}'), enabled = p_enabled
       where id = p_id returning id into v_id;
      if v_id is null then raise exception 'login provider not found'; end if;
    end if;
    return v_id;
  end $$;

-- ---- OIDC round trip (state, PKCE verifier, nonce): one use, ten minutes ----
create function core.auth_flow_put(p_state text, p_provider uuid, p_verifier text, p_nonce text, p_return text) returns void
  language sql security definer set search_path = core, public, pg_temp as $$
    delete from core.auth_flow where expires_at < now();
    insert into core.auth_flow (state, provider_id, verifier, nonce, return_to, expires_at)
    values (p_state, p_provider, p_verifier, p_nonce, p_return, now() + interval '10 minutes');
  $$;

create function core.auth_flow_take(p_state text)
  returns table (provider_id uuid, verifier text, nonce text, return_to text)
  language sql security definer set search_path = core, public, pg_temp as $$
    delete from core.auth_flow where state = p_state and expires_at > now()
    returning provider_id, verifier, nonce, return_to
  $$;

-- The user an external identity logs in as. Known identity: its user. New identity: only when
-- the provider vouches for the e-mail and an active user with that e-mail exists (invited).
create function core.auth_identity_resolve(p_provider uuid, p_subject text, p_email text, p_email_ok boolean)
  returns uuid
  language plpgsql security definer set search_path = core, public, pg_temp as $$
  declare v_user uuid;
  begin
    select i.user_id into v_user from core.user_identity i join core.app_user u on u.id = i.user_id
     where i.provider_id = p_provider and i.subject = p_subject and u.status = 'active';
    if v_user is not null then return v_user; end if;
    if not p_email_ok or p_email is null then return null; end if;
    select id into v_user from core.app_user where email = p_email::citext and status = 'active';
    if v_user is null then return null; end if;
    insert into core.user_identity (provider_id, subject, user_id, email) values (p_provider, p_subject, v_user, p_email)
    on conflict do nothing;
    return v_user;
  end $$;

-- ---- Set-password links (invitations and resets), one use ----
create function core.auth_reset_create(p_actor uuid, p_user uuid, p_hash text, p_hours int) returns void
  language plpgsql security definer set search_path = core, public, pg_temp as $$
  begin
    -- The owner of a company the person belongs to.
    if not exists (
      select 1 from core.user_role mine join core.role r on r.id = mine.role_id
        join core.user_role theirs on theirs.company_id = mine.company_id
       where mine.user_id = p_actor and r.key = 'owner' and theirs.user_id = p_user
    ) then raise exception 'only an owner of the person''s company sends a set-password link'; end if;
    delete from core.auth_reset where user_id = p_user and used_at is null;
    insert into core.auth_reset (token_hash, user_id, created_by, expires_at)
    values (p_hash, p_user, p_actor, now() + make_interval(hours => p_hours));
  end $$;

create function core.auth_reset_use(p_hash text) returns uuid
  language sql security definer set search_path = core, public, pg_temp as $$
    update core.auth_reset set used_at = now()
     where token_hash = p_hash and used_at is null and expires_at > now()
    returning user_id
  $$;

create function core.auth_reset_peek(p_hash text) returns text
  language sql stable security definer set search_path = core, public, pg_temp as $$
    select u.email::text from core.auth_reset r join core.app_user u on u.id = r.user_id
     where r.token_hash = p_hash and r.used_at is null and r.expires_at > now()
  $$;

-- People of a company and how they log in (owners' users page).
create function core.auth_people(p_actor uuid, p_company uuid)
  returns table (user_id uuid, email text, display_name text, status text, roles text[], has_password boolean, providers text[], last_seen timestamptz)
  language plpgsql stable security definer set search_path = core, public, pg_temp as $$
  begin
    if not exists (select 1 from core.user_role ur join core.role r on r.id = ur.role_id
                    where ur.user_id = p_actor and r.key = 'owner' and ur.company_id = p_company) then
      raise exception 'only the company owner sees how people log in';
    end if;
    return query
      select u.id, u.email::text, u.display_name, u.status,
             array_agg(distinct r.key), exists (select 1 from core.user_credential c where c.user_id = u.id),
             coalesce((select array_agg(distinct p.label) from core.user_identity i join core.auth_provider p on p.id = i.provider_id where i.user_id = u.id), '{}'),
             (select max(s.last_seen_at) from core.auth_session s where s.user_id = u.id)
        from core.user_role ur join core.app_user u on u.id = ur.user_id join core.role r on r.id = ur.role_id
       where ur.company_id = p_company
       group by u.id order by u.display_name;
  end $$;

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'core' and p.proname like 'auth\_%'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to erp4_app', f);
  end loop;
end $$;
