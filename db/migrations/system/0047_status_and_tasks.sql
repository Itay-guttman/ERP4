-- 0047: monday-style status columns and the tasks & projects module (29.11.2026).
-- How each status column looks on a screen: 'fill' (the whole cell, like monday) or 'pill'.
alter table ui.view add column styles jsonb not null default '{}' check (jsonb_typeof(styles) = 'object');

-- Tasks & projects (monday-style): a project is a board, groups split it, tasks have sub-items
-- and updates (one-to-many screens below them), priority, timeline and progress.
alter table proj.project add column color text check (length(color) <= 20);
alter table proj.project add column owner_id uuid;
alter table proj.project add foreign key (owner_id, company_id) references hr.employee (id, company_id);

create table proj."group" (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  project_id uuid not null,
  name text not null check (length(name) between 1 and 120),
  color text check (length(color) <= 20),
  position int not null default 0,
  custom jsonb not null default '{}',
  unique (id, company_id),
  foreign key (project_id, company_id) references proj.project (id, company_id)
);

alter table proj.task drop constraint task_status_check;
alter table proj.task add constraint task_status_check
  check (status in ('todo', 'in_progress', 'stuck', 'review', 'done'));
alter table proj.task add column group_id uuid;
alter table proj.task add foreign key (group_id, company_id) references proj."group" (id, company_id);
alter table proj.task add column priority text check (priority in ('low', 'medium', 'high', 'critical'));
alter table proj.task add column start_date date;
alter table proj.task add column progress numeric(5, 2) check (progress between 0 and 100);
alter table proj.task add column description text;

create table proj.subtask (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  task_id uuid not null,
  title text not null check (length(title) between 1 and 300),
  assignee_id uuid,
  status text not null default 'todo' check (status in ('todo', 'in_progress', 'stuck', 'done')),
  due_date date,
  custom jsonb not null default '{}',
  unique (id, company_id),
  foreign key (task_id, company_id) references proj.task (id, company_id),
  foreign key (assignee_id, company_id) references hr.employee (id, company_id)
);

create table proj.update (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  task_id uuid not null,
  body text not null check (length(body) between 1 and 5000),
  custom jsonb not null default '{}',
  unique (id, company_id),
  foreign key (task_id, company_id) references proj.task (id, company_id)
);

select core.tenant_table(t) from unnest(array['proj."group"', 'proj.subtask', 'proj.update']::regclass[]) as t;
