-- 0076: who opened an account (open sign-up), for the installation admin: the person's name and
-- e-mail from Google, their Workspace domain, which product they came to, where they came from
-- (UTM tags and referrer) and their browser. Installation-wide, readable only by the admin.

create table core.signup_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references core.app_user (id),
  email citext not null,
  name text check (length(name) <= 200),
  picture text check (length(picture) <= 500),
  workspace_domain text check (length(workspace_domain) <= 200),
  locale text check (length(locale) <= 20),
  provider text not null check (length(provider) <= 20),
  edition text check (length(edition) <= 20),
  source jsonb not null default '{}' check (pg_column_size(source) <= 4000),
  ip text check (length(ip) <= 100),
  user_agent text check (length(user_agent) <= 400),
  created_at timestamptz not null default now()
);
create index signup_log_created on core.signup_log (created_at desc);
alter table core.signup_log enable row level security;
-- No policy and no grant: only the definer functions below read or write it.

create function core.signup_log_put(p_user uuid, p_email text, p_name text, p_picture text,
  p_domain text, p_locale text, p_provider text, p_edition text, p_source jsonb, p_ip text, p_agent text)
  returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    -- Once per person, right after the account was opened: no forged or repeated records.
    if not exists (select 1 from core.app_user u where u.id = p_user
                    and u.created_at > now() - interval '10 minutes')
       or exists (select 1 from core.signup_log l where l.user_id = p_user) then
      return;
    end if;
    insert into core.signup_log (user_id, email, name, picture, workspace_domain, locale, provider,
      edition, source, ip, user_agent)
    values (p_user, p_email, left(p_name, 200), left(p_picture, 500), left(p_domain, 200),
      left(p_locale, 20), left(p_provider, 20), left(p_edition, 20), coalesce(p_source, '{}'),
      left(p_ip, 100), left(p_agent, 400));
  end $$;

-- The sign-ups, newest first, with what each person did since: last seen, companies they own.
create function core.signup_list(p_actor uuid, p_limit int)
  returns table (id uuid, created_at timestamptz, email text, name text, picture text,
    workspace_domain text, locale text, provider text, edition text, source jsonb, ip text,
    user_agent text, last_seen timestamptz, companies int, own_companies int)
  language plpgsql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    if not core.auth_is_owner(p_actor) then
      raise exception 'only the installation admin sees sign-ups';
    end if;
    return query
      select l.id, l.created_at, l.email::text, l.name, l.picture, l.workspace_domain, l.locale,
             l.provider, l.edition, l.source, l.ip, l.user_agent,
             (select max(s.last_seen_at) from core.auth_session s where s.user_id = l.user_id),
             (select count(*)::int from core.user_role ur where ur.user_id = l.user_id),
             (select count(*)::int from core.user_role ur join core.company c on c.id = ur.company_id
               join core.role r on r.id = ur.role_id
               where ur.user_id = l.user_id and c.demo is null and r.key = 'owner')
        from core.signup_log l
       order by l.created_at desc
       limit least(greatest(coalesce(p_limit, 200), 1), 1000);
  end $$;

revoke all on function core.signup_log_put(uuid, text, text, text, text, text, text, text, jsonb, text, text) from public;
revoke all on function core.signup_list(uuid, int) from public;
grant execute on function core.signup_log_put(uuid, text, text, text, text, text, text, text, jsonb, text, text) to erp4_app;
grant execute on function core.signup_list(uuid, int) to erp4_app;
