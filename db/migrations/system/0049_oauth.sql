-- 0049: OAuth 2.1 for remote MCP (29.11.2026). Claude, ChatGPT, Codex and other AI clients
-- connect to /mcp the way the MCP authorization spec describes: they register (dynamic client
-- registration), send the person to ERP4 to log in and approve, and get an access token that is
-- an ordinary agent token (companies, read or write, approval queue), plus a refresh token.
-- Only these security-definer functions touch the tables.

create table core.oauth_client (
  id text primary key check (id ~ '^c_[A-Za-z0-9_-]{20,60}$'),
  name text not null check (length(name) between 1 and 100),
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 10),
  created_at timestamptz not null default now()
);

create table core.oauth_code (
  code_hash text primary key,
  client_id text not null references core.oauth_client (id) on delete cascade,
  user_id uuid not null references core.app_user (id),
  redirect_uri text not null,
  code_challenge text not null,
  company_ids uuid[] not null check (cardinality(company_ids) > 0),
  can_write boolean not null,
  write_mode text not null check (write_mode in ('direct', 'approval')),
  resource text,
  expires_at timestamptz not null
);

-- One approval of a client by a person: survives token rotation, ends when the person revokes.
create table core.oauth_grant (
  id uuid primary key default gen_random_uuid(),
  client_id text not null references core.oauth_client (id) on delete cascade,
  user_id uuid not null references core.app_user (id),
  company_ids uuid[] not null,
  can_write boolean not null,
  write_mode text not null,
  current_token_id uuid references core.api_token (id),
  refresh_hash text unique,
  prev_refresh_hash text,
  refresh_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- A one-use form token for the approval page, tied to the browser session.
create table core.oauth_consent (
  token_hash text primary key,
  session_hash text not null,
  expires_at timestamptz not null
);

revoke all on core.oauth_client, core.oauth_code, core.oauth_grant, core.oauth_consent from public, erp4_app;

create function core.oauth_register(p_id text, p_name text, p_uris text[]) returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    -- A ceiling on registrations: registration is open to anyone by design.
    if (select count(*) from core.oauth_client where created_at > now() - interval '1 hour') >= 200 then
      raise exception 'too many client registrations; try again later';
    end if;
    insert into core.oauth_client (id, name, redirect_uris) values (p_id, p_name, p_uris);
  end $$;

create function core.oauth_client_get(p_id text)
  returns table (id text, name text, redirect_uris text[])
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select id, name, redirect_uris from core.oauth_client where id = p_id
  $$;

create function core.oauth_consent_put(p_hash text, p_session text) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    delete from core.oauth_consent where expires_at < now();
    insert into core.oauth_consent (token_hash, session_hash, expires_at) values (p_hash, p_session, now() + interval '15 minutes');
  $$;

create function core.oauth_consent_take(p_hash text, p_session text) returns boolean
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    with d as (delete from core.oauth_consent where token_hash = p_hash and session_hash = p_session and expires_at > now() returning 1)
    select exists (select 1 from d)
  $$;

create function core.oauth_code_put(p_hash text, p_client text, p_user uuid, p_redirect text, p_challenge text,
  p_companies uuid[], p_write boolean, p_mode text, p_resource text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    -- Only companies the person belongs to.
    if exists (select 1 from unnest(p_companies) c
                where not exists (select 1 from core.user_role ur where ur.user_id = p_user and ur.company_id = c)) then
      raise exception 'a company the person does not belong to';
    end if;
    delete from core.oauth_code where expires_at < now();
    insert into core.oauth_code (code_hash, client_id, user_id, redirect_uri, code_challenge, company_ids, can_write, write_mode, resource, expires_at)
    values (p_hash, p_client, p_user, p_redirect, p_challenge, p_companies, p_write, p_mode, p_resource, now() + interval '5 minutes');
  end $$;

create function core.oauth_code_take(p_hash text)
  returns table (client_id text, user_id uuid, redirect_uri text, code_challenge text, company_ids uuid[], can_write boolean, write_mode text, resource text)
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    delete from core.oauth_code where code_hash = p_hash and expires_at > now()
    returning client_id, user_id, redirect_uri, code_challenge, company_ids, can_write, write_mode, resource
  $$;

create function core.oauth_grant_create(p_client text, p_user uuid, p_companies uuid[], p_write boolean, p_mode text,
  p_token uuid, p_refresh text) returns uuid
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    insert into core.oauth_grant (client_id, user_id, company_ids, can_write, write_mode, current_token_id, refresh_hash, refresh_expires_at)
    values (p_client, p_user, p_companies, p_write, p_mode, p_token, p_refresh, now() + interval '60 days')
    returning id
  $$;

-- A refresh: the grant is alive, its current access token was not revoked by the person, and
-- the person is still active. The caller then rotates (new token, new refresh).
create function core.oauth_grant_for_refresh(p_refresh text, p_client text)
  returns table (id uuid, user_id uuid, company_ids uuid[], can_write boolean, write_mode text, current_token_id uuid)
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select g.id, g.user_id, g.company_ids, g.can_write, g.write_mode, g.current_token_id
      from core.oauth_grant g
      join core.app_user u on u.id = g.user_id and u.status = 'active'
      left join core.api_token t on t.id = g.current_token_id
     where g.refresh_hash = p_refresh and g.client_id = p_client and g.revoked_at is null
       and g.refresh_expires_at > now() and (t.id is null or t.revoked_at is null)
  $$;

create function core.oauth_grant_rotate(p_id uuid, p_old_refresh text, p_token uuid, p_refresh text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare v_old uuid;
  begin
    select current_token_id into v_old from core.oauth_grant where id = p_id and refresh_hash = p_old_refresh for update;
    if not found then return false; end if;
    update core.oauth_grant set current_token_id = p_token, refresh_hash = p_refresh, prev_refresh_hash = p_old_refresh,
           refresh_expires_at = now() + interval '60 days' where id = p_id;
    -- The old access token ends now (rotation, not the person's revocation).
    update core.api_token set revoked_at = now() where id = v_old and revoked_at is null;
    return true;
  end $$;

-- A refresh token used twice means it leaked: the whole grant ends (OAuth 2.1 reuse detection).
create function core.oauth_refresh_reuse(p_refresh text, p_client text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare g core.oauth_grant;
  begin
    select * into g from core.oauth_grant where prev_refresh_hash = p_refresh and client_id = p_client and revoked_at is null;
    if not found then return false; end if;
    update core.oauth_grant set revoked_at = now() where id = g.id;
    update core.api_token set revoked_at = now() where id = g.current_token_id and revoked_at is null;
    return true;
  end $$;

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'core' and p.proname like 'oauth\_%'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to erp4_app', f);
  end loop;
end $$;
