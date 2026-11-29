-- 0038: service contracts and subscriptions (Itay, 29.11.2026): service companies, SaaS by
-- seats, and usage or credits (like an API billed per user or per credit). A contract has lines:
--   fixed    - a fixed fee per period (support, maintenance, retainer);
--   per_seat - price × seats (users), seats change any time and count from the next bill;
--   usage    - included units per period (credits) and a price per unit beyond them.
-- Billing runs per period and issues normal tax invoices through AR; a period is billed once.
create schema if not exists sub;
grant usage on schema sub to erp4_app;

create table sub.contract (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  customer_id uuid not null,
  name text not null check (length(name) between 1 and 200),
  start_date date not null,
  end_date date,
  period text not null check (period in ('monthly', 'quarterly', 'yearly')),
  currency char(3) not null references ledger.currency (code),
  next_bill_date date not null,
  paused boolean not null default false,
  custom jsonb not null default '{}',
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (id, company_id),
  check (end_date is null or end_date >= start_date),
  foreign key (customer_id, company_id) references ar.customer (id, company_id)
);
select core.tenant_table('sub.contract');

create table sub.contract_line (
  id uuid primary key default gen_random_uuid(),
  contract_id uuid not null,
  company_id uuid not null references core.company (id),
  line_no int not null,
  kind text not null check (kind in ('fixed', 'per_seat', 'usage')),
  description text not null check (length(description) between 1 and 300),
  unit_price numeric(20,6) not null check (unit_price >= 0),
  quantity numeric(20,6) not null default 1 check (quantity >= 0),
  included_units numeric(20,6) not null default 0 check (included_units >= 0),
  overage_price numeric(20,6) not null default 0 check (overage_price >= 0),
  tax_code text not null default 'VAT',
  unique (id, company_id),
  unique (contract_id, line_no),
  foreign key (contract_id, company_id) references sub.contract (id, company_id)
);
select core.tenant_table('sub.contract_line');

create table sub.usage (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  line_id uuid not null,
  usage_date date not null,
  quantity numeric(20,6) not null check (quantity > 0),
  -- The reporting system's id for this usage: reporting it twice counts it once.
  reference text not null check (length(reference) between 1 and 200),
  invoice_id uuid,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (line_id, reference),
  foreign key (line_id, company_id) references sub.contract_line (id, company_id)
);
create index on sub.usage (line_id, usage_date) where invoice_id is null;
select core.tenant_table('sub.usage');

create table sub.bill_run (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  contract_id uuid not null,
  period_start date not null,
  period_end date not null,
  invoice_id uuid not null,
  total numeric(20,6) not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (contract_id, period_start),
  foreign key (contract_id, company_id) references sub.contract (id, company_id)
);
alter table sub.bill_run enable row level security;
create policy tenant on sub.bill_run to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on sub.bill_run to erp4_app;
-- Billed usage and runs never change.
create or replace function sub.usage_guard() returns trigger language plpgsql as $$
begin
  if old.invoice_id is not null then raise exception 'billed usage cannot change'; end if;
  return new;
end $$;
create trigger usage_guard before update or delete on sub.usage for each row execute function sub.usage_guard();
