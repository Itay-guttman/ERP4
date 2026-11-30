-- 0073: the Spend apps (ops/plans/2026-11-30-spend-apps.md): Procure (proc), AP capture (apinv),
-- Expense (exp) and what they share (spend): the file archive, approval rules and steps, numbering.
-- Tables follow the entity engine (packages/entities), so every one gets the monday-style table,
-- Priority-style sub-screens, REST and MCP. Status, totals and links are set only by the domain
-- commands: the guard triggers below refuse them from the generic create/update, and lock a
-- document (and its lines) once it leaves draft. A command marks itself with
-- set_config('spend.system', 'on', true) for the length of its transaction.

create schema if not exists spend;
create schema if not exists proc;
create schema if not exists apinv;
create schema if not exists exp;
grant usage on schema spend, proc, apinv, exp to erp4_app;

-- Is the current statement run by a Spend command (not the generic entity routes)?
create function spend.is_system() returns boolean language sql stable as $$
  select coalesce(current_setting('spend.system', true), '') = 'on'
$$;

-- The default of a column, evaluated (a read-only column of a new record starts there, or null).
create function spend.col_default(t regclass, col text) returns text language plpgsql stable as $$
declare expr text; v text;
begin
  select pg_get_expr(d.adbin, d.adrelid) into expr
    from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = t and a.attname = col;
  if expr is null then return null; end if;
  execute 'select (' || expr || ')::text' into v;
  return v;
end $$;

-- Document guard. Arguments: read-only columns (comma separated), the states in which a person may
-- edit the document, the state a new document starts in.
create function spend.guard_doc() returns trigger language plpgsql as $$
declare
  ro text[] := string_to_array(tg_argv[0], ',');
  open_states text[] := string_to_array(tg_argv[1], ',');
  col text;
  o jsonb;
  n jsonb;
begin
  if spend.is_system() then return new; end if;
  if tg_op = 'INSERT' then
    foreach col in array ro loop
      new := jsonb_populate_record(new, jsonb_build_object(col, spend.col_default(tg_relid, col)));
    end loop;
    new := jsonb_populate_record(new, jsonb_build_object('status', tg_argv[2]));
    return new;
  end if;
  o := to_jsonb(old);
  n := to_jsonb(new);
  foreach col in array ro loop
    if (o -> col) is distinct from (n -> col) then
      raise exception 'spend: % is set by the system', col using errcode = 'P0001';
    end if;
  end loop;
  if not (old.status = any (open_states))
     and (o - 'custom') is distinct from (n - 'custom') then
    raise exception 'spend: this document is % and can no longer be changed', old.status using errcode = 'P0001';
  end if;
  return new;
end $$;

-- Line guard. Arguments: parent table, the line's reference column, the parent states that allow
-- changes, read-only columns of the line (comma separated, may be empty).
create function spend.guard_line() returns trigger language plpgsql as $$
declare
  st text;
  ro text[] := string_to_array(nullif(tg_argv[3], ''), ',');
  col text;
  pid uuid;
begin
  if spend.is_system() then return new; end if;
  for pid in select distinct x from unnest(array[
      (to_jsonb(new) ->> tg_argv[1])::uuid,
      case when tg_op = 'UPDATE' then (to_jsonb(old) ->> tg_argv[1])::uuid end]) as x where x is not null loop
    execute format('select status from %s where id = $1', tg_argv[0]) into st using pid;
    if st is not null and not (st = any (string_to_array(tg_argv[2], ','))) then
      raise exception 'spend: the document is % and its lines can no longer be changed', st using errcode = 'P0001';
    end if;
  end loop;
  if ro is not null then
    foreach col in array ro loop
      if tg_op = 'INSERT' then
        new := jsonb_populate_record(new, jsonb_build_object(col, spend.col_default(tg_relid, col)));
      elsif (to_jsonb(old) -> col) is distinct from (to_jsonb(new) -> col) then
        raise exception 'spend: % is set by the system', col using errcode = 'P0001';
      end if;
    end loop;
  end if;
  return new;
end $$;

-- Keeps a parent's total equal to the sum of its live lines. Arguments: parent table, the line's
-- reference column, the line table, the amount column of the line.
create function spend.roll_total() returns trigger language plpgsql as $$
declare
  pid uuid;
  prev text := coalesce(current_setting('spend.system', true), '');
begin
  perform set_config('spend.system', 'on', true);
  for pid in select distinct x from unnest(array[
      case when tg_op <> 'DELETE' then (to_jsonb(new) ->> tg_argv[1])::uuid end,
      case when tg_op <> 'INSERT' then (to_jsonb(old) ->> tg_argv[1])::uuid end]) as x where x is not null loop
    execute format(
      'update %1$s set total = (select coalesce(sum(%4$I), 0) from %3$s where %2$I = $1 and archived_at is null) where id = $1',
      tg_argv[0], tg_argv[1], tg_argv[2], tg_argv[3]) using pid;
  end loop;
  perform set_config('spend.system', prev, true);
  return null;
end $$;

-- Document numbers (PR-0001, INV-0001, EXP-0001): one counter row per company and series, locked.
create table spend.series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);
alter table spend.series enable row level security;
create policy tenant on spend.series to erp4_app
  using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on spend.series to erp4_app;

create function spend.assign_no() returns trigger language plpgsql as $$
declare n bigint;
begin
  insert into spend.series (company_id, series) values (new.company_id, tg_argv[0]) on conflict do nothing;
  update spend.series set next_no = next_no + 1 where company_id = new.company_id and series = tg_argv[0]
    returning next_no - 1 into n;
  new.doc_no := tg_argv[0] || '-' || lpad(n::text, 4, '0');
  return new;
end $$;

-- The archive: original invoices, receipts and quotes, kept as they arrived. Never updated or deleted.
create table spend.file (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  mime text not null check (mime in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  size numeric(20, 6) not null check (size > 0 and size <= 10485760),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  kind text not null default 'other' check (kind in ('invoice', 'receipt', 'quote', 'other')),
  unique (company_id, sha256),
  unique (id, company_id)
);
create table spend.file_blob (
  file_id uuid primary key,
  company_id uuid not null,
  content bytea not null,
  foreign key (file_id, company_id) references spend.file (id, company_id)
);
select core.tenant_table('spend.file');
select core.tenant_table('spend.file_blob');
revoke update on spend.file, spend.file_blob from erp4_app;

-- Who approves what: from an amount, by an employee (none: an owner of the company), in order.
create table spend.approval_rule (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  doc_kind text not null default 'request' check (doc_kind in ('request', 'invoice', 'expense')),
  min_amount numeric(20, 6) not null default 0 check (min_amount >= 0),
  approver_id uuid,
  step numeric(20, 6) not null default 1 check (step >= 1 and step <= 20),
  note text,
  unique (id, company_id),
  foreign key (approver_id, company_id) references hr.employee (id, company_id)
);
select core.tenant_table('spend.approval_rule');

-- Settings: mileage rate, the vendor that company-card expenses are billed to, the default account.
create table spend.settings (
  company_id uuid primary key references core.company (id),
  mileage_rate numeric(20, 6) not null default 0,
  card_vendor_id uuid,
  default_account_id uuid,
  foreign key (card_vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (default_account_id, company_id) references ledger.account (id, company_id)
);
alter table spend.settings enable row level security;
create policy tenant on spend.settings to erp4_app
  using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on spend.settings to erp4_app;

-- ---------------------------------------------------------------- Procure
create table proc.budget (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  name text not null,
  department_id uuid,
  period_start date not null,
  period_end date not null,
  amount numeric(20, 6) not null check (amount >= 0),
  check (period_end >= period_start),
  unique (id, company_id),
  foreign key (department_id, company_id) references hr.department (id, company_id)
);
select core.tenant_table('proc.budget');

create table proc.request (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  doc_no text not null,
  title text not null,
  requester_id uuid,
  department_id uuid,
  budget_id uuid,
  vendor_id uuid,
  needed_by date,
  currency char(3) references ledger.currency (code),
  total numeric(20, 6) not null default 0,
  status text not null default 'draft'
    check (status in ('draft', 'pending', 'approved', 'rejected', 'ordered', 'cancelled')),
  po_id uuid,
  notes text,
  unique (company_id, doc_no),
  unique (id, company_id),
  foreign key (requester_id, company_id) references hr.employee (id, company_id),
  foreign key (department_id, company_id) references hr.department (id, company_id),
  foreign key (budget_id, company_id) references proc.budget (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (po_id, company_id) references purch.po (id, company_id)
);
select core.tenant_table('proc.request');
create trigger number before insert on proc.request for each row execute function spend.assign_no('PR');
create trigger guard before insert or update on proc.request for each row
  execute function spend.guard_doc('doc_no,status,total,po_id', 'draft,rejected', 'draft');

create table proc.request_line (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  request_id uuid not null,
  item_id uuid,
  description text not null,
  qty numeric(20, 6) not null check (qty > 0),
  unit_price numeric(20, 6) not null check (unit_price >= 0),
  amount numeric(20, 6) not null default 0,
  warehouse_id uuid,
  unique (id, company_id),
  foreign key (request_id, company_id) references proc.request (id, company_id),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id)
);
select core.tenant_table('proc.request_line');
create function proc.line_amount() returns trigger language plpgsql as $$
begin
  new.amount := round(new.qty * new.unit_price, 6);
  return new;
end $$;
create trigger guard before insert or update on proc.request_line for each row
  execute function spend.guard_line('proc.request', 'request_id', 'draft,rejected', '');
create trigger amount before insert or update on proc.request_line for each row execute function proc.line_amount();
create trigger total after insert or update on proc.request_line for each row
  execute function spend.roll_total('proc.request', 'request_id', 'proc.request_line', 'amount');

create table proc.rfq (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  doc_no text not null,
  title text not null,
  request_id uuid,
  due_date date,
  status text not null default 'open' check (status in ('open', 'awarded', 'closed')),
  notes text,
  unique (company_id, doc_no),
  unique (id, company_id),
  foreign key (request_id, company_id) references proc.request (id, company_id)
);
select core.tenant_table('proc.rfq');
create trigger number before insert on proc.rfq for each row execute function spend.assign_no('RFQ');
create trigger guard before insert or update on proc.rfq for each row
  execute function spend.guard_doc('doc_no,status', 'open', 'open');

create table proc.quote (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  rfq_id uuid not null,
  vendor_id uuid not null,
  total numeric(20, 6) not null check (total >= 0),
  lead_days numeric(20, 6),
  valid_until date,
  file_id uuid,
  status text not null default 'received' check (status in ('received', 'awarded', 'declined')),
  notes text,
  unique (id, company_id),
  foreign key (rfq_id, company_id) references proc.rfq (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (file_id, company_id) references spend.file (id, company_id)
);
select core.tenant_table('proc.quote');
create trigger guard before insert or update on proc.quote for each row
  execute function spend.guard_line('proc.rfq', 'rfq_id', 'open', 'status');

-- ---------------------------------------------------------------- AP capture
create table apinv.invoice (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  doc_no text not null,
  file_id uuid,
  source text not null default 'manual' check (source in ('manual', 'upload', 'email', 'api')),
  vendor_id uuid,
  vendor_name text,
  vendor_tax_id text,
  invoice_no text,
  invoice_date date,
  due_date date,
  currency char(3) references ledger.currency (code),
  subtotal numeric(20, 6),
  tax numeric(20, 6),
  total numeric(20, 6),
  allocation_number text,
  po_id uuid,
  expense_account_id uuid,
  status text not null default 'review'
    check (status in ('review', 'pending', 'approved', 'posted', 'paid', 'rejected', 'duplicate')),
  confidence numeric(20, 6),
  ai_note text,
  bill_id uuid,
  notes text,
  unique (company_id, doc_no),
  unique (id, company_id),
  foreign key (file_id, company_id) references spend.file (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (po_id, company_id) references purch.po (id, company_id),
  foreign key (expense_account_id, company_id) references ledger.account (id, company_id),
  foreign key (bill_id, company_id) references ap.bill (id, company_id)
);
select core.tenant_table('apinv.invoice');
create index on apinv.invoice (company_id, vendor_id, invoice_no);
create trigger number before insert on apinv.invoice for each row execute function spend.assign_no('INV');
create trigger guard before insert or update on apinv.invoice for each row
  execute function spend.guard_doc('doc_no,status,file_id,source,confidence,ai_note,bill_id', 'review,rejected,duplicate', 'review');

create table apinv.line (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  invoice_id uuid not null,
  description text not null,
  qty numeric(20, 6),
  unit_price numeric(20, 6),
  amount numeric(20, 6) not null,
  expense_account_id uuid,
  tax_code text,
  po_line_id uuid,
  unique (id, company_id),
  foreign key (invoice_id, company_id) references apinv.invoice (id, company_id),
  foreign key (expense_account_id, company_id) references ledger.account (id, company_id),
  foreign key (po_line_id, company_id) references purch.po_line (id, company_id)
);
select core.tenant_table('apinv.line');
create trigger guard before insert or update on apinv.line for each row
  execute function spend.guard_line('apinv.invoice', 'invoice_id', 'review,rejected,duplicate', '');

-- ---------------------------------------------------------------- Expense
create table exp.category (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  name text not null,
  account_id uuid not null,
  max_amount numeric(20, 6),
  receipt_over numeric(20, 6),
  tax_code text,
  unique (id, company_id),
  foreign key (account_id, company_id) references ledger.account (id, company_id)
);
select core.tenant_table('exp.category');

create table exp.report (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  doc_no text not null,
  title text not null,
  employee_id uuid not null,
  purpose text,
  currency char(3) references ledger.currency (code),
  total numeric(20, 6) not null default 0,
  status text not null default 'draft'
    check (status in ('draft', 'submitted', 'approved', 'rejected', 'posted', 'reimbursed')),
  bill_id uuid,
  card_bill_id uuid,
  unique (company_id, doc_no),
  unique (id, company_id),
  foreign key (employee_id, company_id) references hr.employee (id, company_id),
  foreign key (bill_id, company_id) references ap.bill (id, company_id),
  foreign key (card_bill_id, company_id) references ap.bill (id, company_id)
);
select core.tenant_table('exp.report');
create trigger number before insert on exp.report for each row execute function spend.assign_no('EXP');
create trigger guard before insert or update on exp.report for each row
  execute function spend.guard_doc('doc_no,status,total,bill_id,card_bill_id', 'draft,rejected', 'draft');

create table exp.expense (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  report_id uuid,
  employee_id uuid not null,
  merchant text not null,
  spent_on date not null,
  amount numeric(20, 6) not null check (amount > 0),
  tax numeric(20, 6) check (tax >= 0),
  currency char(3) references ledger.currency (code),
  category_id uuid,
  payment text not null default 'personal' check (payment in ('personal', 'company_card')),
  distance_km numeric(20, 6) check (distance_km > 0),
  billable boolean,
  project_id uuid,
  customer_id uuid,
  file_id uuid,
  source text not null default 'manual' check (source in ('manual', 'scan', 'card')),
  policy_note text,
  description text,
  unique (id, company_id),
  check (tax is null or tax <= amount),
  foreign key (report_id, company_id) references exp.report (id, company_id),
  foreign key (employee_id, company_id) references hr.employee (id, company_id),
  foreign key (category_id, company_id) references exp.category (id, company_id),
  foreign key (project_id, company_id) references proj.project (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id),
  foreign key (file_id, company_id) references spend.file (id, company_id)
);
select core.tenant_table('exp.expense');
create trigger guard before insert or update on exp.expense for each row
  execute function spend.guard_line('exp.report', 'report_id', 'draft,rejected', 'source,policy_note');
create trigger total after insert or update on exp.expense for each row
  execute function spend.roll_total('exp.report', 'report_id', 'exp.expense', 'amount');

-- An employee is billed (and reimbursed) as an AP vendor of their own, created on first use.
create table exp.employee_vendor (
  company_id uuid not null references core.company (id),
  employee_id uuid not null,
  vendor_id uuid not null,
  primary key (company_id, employee_id),
  foreign key (employee_id, company_id) references hr.employee (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id)
);
alter table exp.employee_vendor enable row level security;
create policy tenant on exp.employee_vendor to erp4_app
  using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on exp.employee_vendor to erp4_app;

-- ---------------------------------------------------------------- Approval steps
-- One row per step of one document; the document's own column links it, so each document shows its
-- steps as a sub-screen. Set only by the commands.
create table spend.approval (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  request_id uuid,
  invoice_id uuid,
  report_id uuid,
  step numeric(20, 6) not null,
  amount numeric(20, 6),
  approver_id uuid,
  status text not null default 'waiting' check (status in ('waiting', 'pending', 'approved', 'rejected', 'skipped')),
  decided_by text,
  decided_on date,
  comment text,
  unique (id, company_id),
  check (num_nonnulls(request_id, invoice_id, report_id) = 1),
  foreign key (request_id, company_id) references proc.request (id, company_id),
  foreign key (invoice_id, company_id) references apinv.invoice (id, company_id),
  foreign key (report_id, company_id) references exp.report (id, company_id),
  foreign key (approver_id, company_id) references hr.employee (id, company_id)
);
select core.tenant_table('spend.approval');
create function spend.guard_system() returns trigger language plpgsql as $$
begin
  if not spend.is_system() then
    raise exception 'spend: approval steps are set by the system' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger guard before insert or update on spend.approval for each row execute function spend.guard_system();

-- Comments on a document (Stampli's conversation on the invoice): a sub-screen of each document,
-- open at every stage. The author's name is set from the person who wrote it.
create table spend.comment (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  request_id uuid,
  invoice_id uuid,
  report_id uuid,
  author text,
  body text not null check (length(body) between 1 and 5000),
  unique (id, company_id),
  check (num_nonnulls(request_id, invoice_id, report_id) = 1),
  foreign key (request_id, company_id) references proc.request (id, company_id),
  foreign key (invoice_id, company_id) references apinv.invoice (id, company_id),
  foreign key (report_id, company_id) references exp.report (id, company_id)
);
select core.tenant_table('spend.comment');
-- Comments are a record of the conversation: written once, never edited (they may be archived).
create function spend.comment_author() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and (to_jsonb(new) - 'archived_at') is distinct from (to_jsonb(old) - 'archived_at') then
    raise exception 'spend: a comment is not edited; add another one' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' then
    new.author := (select coalesce(nullif(display_name, ''), email::text) from core.app_user where id = new.created_by);
  end if;
  return new;
end $$;
create trigger author before insert or update on spend.comment for each row execute function spend.comment_author();

-- ---------------------------------------------------------------- Who may change what (review)
-- Is the signed-in principal an owner of the company? API tokens (whose principal is the token)
-- never are.
create function spend.is_owner(p_company uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from core.user_role ur join core.role r on r.id = ur.role_id
     where ur.user_id = core.current_principal_id() and ur.company_id = p_company and r.key = 'owner')
$$;

-- Approval rules decide who approves: only an owner changes them.
create function spend.owner_only() returns trigger language plpgsql as $$
begin
  if not spend.is_system() and not spend.is_owner(new.company_id) then
    raise exception 'spend: only an owner of the company changes %', tg_argv[0] using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger owner_only before insert or update on spend.approval_rule for each row
  execute function spend.owner_only('approval rules');

-- An approver is the employee with the signed-in person's email: only an owner changes an email.
create function spend.employee_email() returns trigger language plpgsql as $$
begin
  if new.email is distinct from old.email and not spend.is_owner(new.company_id) then
    raise exception 'spend: only an owner of the company changes an employee''s email (it decides who approves)'
      using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger spend_email before update on hr.employee for each row execute function spend.employee_email();

-- A comment is hidden only by its author or an owner.
create function spend.comment_archive() returns trigger language plpgsql as $$
begin
  if new.archived_at is distinct from old.archived_at and old.created_by <> core.current_principal_id()
     and not spend.is_owner(old.company_id) then
    raise exception 'spend: only the author or an owner hides a comment' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger hide before update on spend.comment for each row execute function spend.comment_archive();

-- A company-card charge stays as the card feed sent it (amount, date, card, reference, employee).
create function spend.card_line() returns trigger language plpgsql as $$
begin
  if not spend.is_system() and old.source = 'card' and (
       new.amount is distinct from old.amount or new.spent_on is distinct from old.spent_on
       or new.payment is distinct from old.payment or new.description is distinct from old.description
       or new.currency is distinct from old.currency or new.employee_id is distinct from old.employee_id
       or new.archived_at is distinct from old.archived_at) then
    raise exception 'spend: a company card charge keeps its amount, date, payment and reference, and stays on the books' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger card before update on exp.expense for each row execute function spend.card_line();
