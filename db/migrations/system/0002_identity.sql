-- 0002: identity, tenancy and Row-Level Security (ADR-0003).
-- erp4_app (NOLOGIN) holds the runtime privileges. The server logs in as erp4_runtime
-- (LOGIN NOINHERIT, member of erp4_app, created by the migrate script) and every request
-- runs SET LOCAL ROLE erp4_app. RESET ROLE therefore leaves a role with no privileges.
-- The owner role is used only for migrations and installation setup.
do $$
begin
  if not exists (select from pg_roles where rolname = 'erp4_app') then
    create role erp4_app nologin;
  end if;
  if not pg_has_role(current_user, 'erp4_app', 'USAGE')
     and not (select rolsuper from pg_roles where rolname = current_user) then
    begin
      execute format('grant erp4_app to %I', current_user);
    exception when insufficient_privilege then
      raise exception 'The migration owner % needs ADMIN on role erp4_app (or superuser).', current_user;
    end;
  end if;
end $$;

create extension if not exists citext;

-- Session context set by the kernel with set_config(..., true).
create or replace function core.current_principal_id() returns uuid
  language sql stable as $$ select nullif(current_setting('app.principal_id', true), '')::uuid $$;

create or replace function core.current_company_ids() returns uuid[]
  language sql stable as $$
    select coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[], '{}'::uuid[])
  $$;

create table core.company (
  id uuid primary key default gen_random_uuid(),
  parent_id uuid references core.company (id),
  code text not null unique,
  name_he text not null,
  name_en text not null,
  legal_id text,
  vat_id text,
  country char(2) not null,
  functional_currency char(3) not null,
  timezone text not null default 'Asia/Jerusalem',
  is_elimination boolean not null default false,
  created_at timestamptz not null default now()
);

create table core.app_user (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique,
  display_name text not null,
  locale text not null default 'he' check (locale in ('he', 'en')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now()
);

create table core.role (
  id uuid primary key default gen_random_uuid(),
  key text not null unique,
  label_he text not null,
  label_en text not null
);

create table core.user_role (
  user_id uuid not null references core.app_user (id),
  role_id uuid not null references core.role (id),
  company_id uuid not null references core.company (id),
  primary key (user_id, role_id, company_id)
);

-- RLS: a session sees only companies in app.company_ids. Not FORCEd: the owner role is
-- reserved for migrations and installation setup; all requests run as erp4_app.
alter table core.company enable row level security;
create policy company_isolation on core.company
  using (id = any (core.current_company_ids()));

alter table core.user_role enable row level security;
create policy user_role_isolation on core.user_role
  using (company_id = any (core.current_company_ids()))
  with check (company_id = any (core.current_company_ids()));

grant usage on schema core to erp4_app;
grant select on core.company, core.app_user, core.role to erp4_app;
grant select, insert, delete on core.user_role to erp4_app;
