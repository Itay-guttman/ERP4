-- 0030: monday-style columns and screen layouts (Itay, 29.11.2026).
-- Tables are shared by all companies (RLS on company_id), so a column one company adds cannot be
-- a new SQL column: its definition is a row in ui.custom_field and its values live in each
-- record's `custom` jsonb, validated by type on every write. Screens choose a layout per company:
-- table, cards or kanban (grouped by a status column).
create table ui.custom_field (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  entity text not null check (entity ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  key text not null check (key ~ '^c_[a-z0-9_]{1,40}$'),
  type text not null check (type in ('text', 'longtext', 'number', 'money', 'date', 'checkbox', 'status', 'email', 'phone', 'url', 'rating')),
  label jsonb not null,
  options jsonb not null default '[]',
  position int not null default 0,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, entity, key)
);
select core.tenant_table('ui.custom_field', true);

alter table ui.view add column layout text not null default 'table' check (layout in ('table', 'cards', 'kanban')),
                    add column group_by text check (group_by ~ '^[a-z][a-z0-9_]{0,62}$');

do $$
declare t text;
begin
  foreach t in array array['crm.lead', 'crm.opportunity', 'crm.activity', 'hr.employee', 'hr.department',
    'hr.leave_request', 'proj.project', 'proj.task', 'proj.time_entry', 'fa.asset', 'fa.category',
    'mfg.work_order', 'mfg.work_center', 'imp.import_file', 'imp.cost'] loop
    execute format('alter table %s add column custom jsonb not null default ''{}''', t);
  end loop;
end $$;
