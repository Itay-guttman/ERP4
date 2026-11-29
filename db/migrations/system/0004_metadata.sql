-- 0004: metadata engine (spec 5.1-5.6). Customer-built tables live in schema ext.
-- Metadata is installation-wide; data rows in ext tables are company-scoped by RLS.

create table meta.state (
  id int primary key check (id = 1),
  version int not null
);
insert into meta.state (id, version) values (1, 0);

create table meta.entity (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  label_he text not null,
  label_en text not null,
  storage text not null check (storage in ('system', 'ext')),
  table_name text not null,
  is_system boolean not null default false,
  module text not null default 'custom',
  created_version int not null,
  archived_at timestamptz
);

create table meta.field (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references meta.entity (id),
  key text not null,
  type text not null,
  label_he text not null,
  label_en text not null,
  required boolean not null default false,
  options jsonb not null default '{}'::jsonb,
  column_name text,
  ref_entity_id uuid references meta.entity (id),
  is_system boolean not null default false,
  position int not null default 0,
  created_version int not null,
  archived_at timestamptz
);
create unique index field_live_key on meta.field (entity_id, key) where archived_at is null;

create table meta.relation (
  id uuid primary key default gen_random_uuid(),
  parent_entity_id uuid not null references meta.entity (id),
  child_entity_id uuid not null references meta.entity (id),
  fk_field_id uuid not null references meta.field (id),
  kind text not null default 'one_to_many' check (kind in ('one_to_many')),
  created_version int not null,
  archived_at timestamptz
);

create table meta.form (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  entity_id uuid not null references meta.entity (id),
  label_he text not null,
  label_en text not null,
  parent_form_id uuid references meta.form (id),
  relation_id uuid references meta.relation (id),
  position int not null default 0,
  layout jsonb not null default '{}'::jsonb,
  created_version int not null,
  archived_at timestamptz,
  check ((parent_form_id is null) = (relation_id is null))
);

-- Keys are unique among live rows; archived rows keep their key for history.
create unique index entity_live_key on meta.entity (key) where archived_at is null;
create unique index form_live_key on meta.form (key) where archived_at is null;

create table meta.changeset (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  source text not null check (source in ('prompt', 'click', 'api')),
  prompt text,
  plan jsonb not null,
  plan_hash text not null,
  base_version int not null,
  status text not null default 'draft'
    check (status in ('draft', 'validated', 'approved', 'applied', 'rolled_back', 'rejected')),
  ddl_up text,
  ddl_down text,
  created_by uuid not null,
  approved_by uuid,
  approval_expires_at timestamptz,
  applied_version int,
  dry_run_ok boolean not null default false,
  created_at timestamptz not null default now(),
  applied_at timestamptz,
  rolled_back_at timestamptz
);

grant usage on schema meta to erp4_app;
grant select on meta.state, meta.entity, meta.field, meta.relation, meta.form to erp4_app;
-- Changesets (prompts, plans) are read and written only through the owner-side engine,
-- behind API authorization. The runtime role has no access.
grant usage on schema ext to erp4_app;
