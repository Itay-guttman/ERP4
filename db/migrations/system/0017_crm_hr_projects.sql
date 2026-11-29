-- 0017: module foundations (spec 6): CRM, HR, projects. Tables follow the entity engine
-- (`packages/entities`): id, company_id, created_by, created_at, then the fields; same-company
-- composite foreign keys; tenant RLS for erp4_app.

-- Applies the standard tenant policy and grants to a module table.
create or replace function core.tenant_table(t regclass, can_delete boolean default false)
returns void language plpgsql as $$
begin
  execute format('alter table %s enable row level security', t);
  execute format(
    'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
    t);
  execute format('grant select, insert, update%s on %s to erp4_app', case when can_delete then ', delete' else '' end, t);
end $$;

create schema if not exists crm;
create schema if not exists hr;
create schema if not exists proj;
grant usage on schema crm, hr, proj to erp4_app;

create table crm.lead (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  company_name text,
  email text,
  phone text,
  source text not null default 'website' check (source in ('website', 'referral', 'event', 'outbound', 'other')),
  status text not null default 'new' check (status in ('new', 'contacted', 'qualified', 'lost')),
  notes text,
  unique (id, company_id)
);

create table crm.opportunity (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  title text not null,
  customer_id uuid,
  lead_id uuid,
  amount numeric(20, 6),
  stage text not null default 'discovery' check (stage in ('discovery', 'proposal', 'negotiation', 'won', 'lost')),
  expected_close date,
  notes text,
  unique (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id),
  foreign key (lead_id, company_id) references crm.lead (id, company_id)
);

create table crm.activity (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  subject text not null,
  kind text not null default 'call' check (kind in ('call', 'meeting', 'email', 'task')),
  due_date date,
  done boolean not null default false,
  opportunity_id uuid,
  customer_id uuid,
  notes text,
  unique (id, company_id),
  foreign key (opportunity_id, company_id) references crm.opportunity (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id)
);

create table hr.department (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  code text,
  unique (id, company_id)
);

create table hr.employee (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  full_name text not null,
  employee_no text,
  id_number text,
  email text,
  phone text,
  department_id uuid,
  job_title text,
  start_date date,
  status text not null default 'active' check (status in ('active', 'on_leave', 'left')),
  unique (id, company_id),
  foreign key (department_id, company_id) references hr.department (id, company_id)
);

create table hr.leave_request (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  employee_id uuid not null,
  kind text not null default 'vacation' check (kind in ('vacation', 'sick', 'other')),
  from_date date not null,
  to_date date not null,
  status text not null default 'requested' check (status in ('requested', 'approved', 'rejected')),
  note text,
  check (to_date >= from_date),
  unique (id, company_id),
  foreign key (employee_id, company_id) references hr.employee (id, company_id)
);

create table proj.project (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  code text,
  customer_id uuid,
  status text not null default 'planned' check (status in ('planned', 'active', 'on_hold', 'done')),
  start_date date,
  end_date date,
  budget numeric(20, 6),
  description text,
  unique (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id)
);

create table proj.task (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  title text not null,
  project_id uuid not null,
  assignee_id uuid,
  status text not null default 'todo' check (status in ('todo', 'in_progress', 'done')),
  due_date date,
  estimate_hours numeric(20, 6),
  unique (id, company_id),
  foreign key (project_id, company_id) references proj.project (id, company_id),
  foreign key (assignee_id, company_id) references hr.employee (id, company_id)
);

create table proj.time_entry (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  project_id uuid not null,
  task_id uuid,
  employee_id uuid,
  work_date date not null,
  hours numeric(20, 6) not null check (hours > 0 and hours <= 24),
  note text,
  unique (id, company_id),
  foreign key (project_id, company_id) references proj.project (id, company_id),
  foreign key (task_id, company_id) references proj.task (id, company_id),
  foreign key (employee_id, company_id) references hr.employee (id, company_id)
);

select core.tenant_table(t) from unnest(array[
  'crm.lead', 'crm.opportunity', 'crm.activity', 'hr.department', 'hr.employee', 'hr.leave_request',
  'proj.project', 'proj.task', 'proj.time_entry']::regclass[]) as t;
