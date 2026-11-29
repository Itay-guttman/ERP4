-- 0007: the ledger (spec 4, ADR-0004, ADR-0005, ADR-0007).
-- Iron rules enforced here, not only in code: entries balance in functional currency
-- (and in transaction currency when single-currency), posted entries are immutable,
-- closed periods reject postings, legal numbering is gapless.

create table ledger.currency (
  code char(3) primary key check (code ~ '^[A-Z]{3}$'),
  minor_units smallint not null check (minor_units between 0 and 4),
  name_he text not null,
  name_en text not null
);
insert into ledger.currency (code, minor_units, name_he, name_en) values
  ('ILS', 2, 'שקל חדש', 'Israeli new shekel'),
  ('USD', 2, 'דולר ארה"ב', 'US dollar'),
  ('EUR', 2, 'אירו', 'Euro'),
  ('GBP', 2, 'לירה שטרלינג', 'Pound sterling'),
  ('JPY', 0, 'ין יפני', 'Japanese yen');

create table ledger.fx_rate (
  rate_date date not null,
  from_ccy char(3) not null references ledger.currency (code),
  to_ccy char(3) not null references ledger.currency (code),
  rate_type text not null check (rate_type in ('spot', 'average', 'historical', 'budget', 'closing')),
  rate numeric(20, 10) not null check (rate > 0),
  source text not null,
  primary key (rate_date, from_ccy, to_ccy, rate_type)
);

create table ledger.account (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  code text not null,
  name_he text not null,
  name_en text not null,
  type text not null check (type in ('asset', 'liability', 'equity', 'income', 'expense')),
  normal_balance text not null check (normal_balance in ('debit', 'credit')),
  currency char(3) references ledger.currency (code), -- restricts lines to this currency when set
  revalue boolean not null default false,             -- monetary foreign-currency balance
  is_control boolean not null default false,          -- subledger control account (AR, AP, stock)
  control_module text,
  parent_id uuid,
  unified_file_code text,                              -- mapping for the Israeli unified file [VERIFY]
  active boolean not null default true,
  unique (company_id, code),
  unique (id, company_id),
  foreign key (parent_id, company_id) references ledger.account (id, company_id)
);

create table ledger.dimension (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  key text not null,
  label_he text not null,
  label_en text not null,
  unique (company_id, key),
  unique (id, company_id)
);

create table ledger.dimension_value (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  dimension_id uuid not null,
  foreign key (dimension_id, company_id) references ledger.dimension (id, company_id),
  code text not null,
  name_he text not null,
  name_en text not null,
  unique (dimension_id, code)
);

create table ledger.period (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  starts_on date not null,
  ends_on date not null,
  status text not null default 'open' check (status in ('open', 'soft_closed', 'closed')),
  closed_at timestamptz,
  closed_by uuid,
  check (ends_on >= starts_on),
  unique (company_id, starts_on)
);
-- No overlapping periods per company.
create extension if not exists btree_gist;
alter table ledger.period add constraint period_no_overlap
  exclude using gist (company_id with =, daterange(starts_on, ends_on, '[]') with &&);

create table ledger.company_settings (
  company_id uuid primary key references core.company (id),
  functional_currency char(3) not null references ledger.currency (code),
  rounding_account_id uuid,
  fx_gain_account_id uuid,
  fx_loss_account_id uuid,
  unrealized_fx_account_id uuid,
  retained_earnings_account_id uuid,
  foreign key (rounding_account_id, company_id) references ledger.account (id, company_id),
  foreign key (fx_gain_account_id, company_id) references ledger.account (id, company_id),
  foreign key (fx_loss_account_id, company_id) references ledger.account (id, company_id),
  foreign key (unrealized_fx_account_id, company_id) references ledger.account (id, company_id),
  foreign key (retained_earnings_account_id, company_id) references ledger.account (id, company_id)
);

-- Gapless numbering: one locked row per company and series (never a Postgres sequence).
create table ledger.series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

create table ledger.journal_entry (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  entry_no bigint not null,
  operation_key text not null,
  request_hash text not null,
  accounting_date date not null,
  period_id uuid not null references ledger.period (id),
  functional_currency char(3) not null references ledger.currency (code),
  source_module text not null,
  source_doc_type text not null,
  source_doc_id text not null,
  source_revision int not null default 1,
  memo text,
  reversal_of_id uuid,
  created_txid bigint not null default txid_current(),
  posted_by uuid not null,
  posted_at timestamptz not null default now(),
  correlation_id uuid,
  unique (company_id, entry_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (reversal_of_id, company_id) references ledger.journal_entry (id, company_id)
);
create unique index journal_entry_one_reversal on ledger.journal_entry (reversal_of_id)
  where reversal_of_id is not null;

create table ledger.journal_line (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  account_id uuid not null,
  debit_txn numeric(20, 6) not null default 0 check (debit_txn >= 0),
  credit_txn numeric(20, 6) not null default 0 check (credit_txn >= 0),
  txn_currency char(3) not null references ledger.currency (code),
  rate numeric(20, 10) not null check (rate > 0),
  rate_type text not null,
  rate_source text not null,
  rate_date date not null,
  debit_func numeric(20, 6) not null default 0 check (debit_func >= 0),
  credit_func numeric(20, 6) not null default 0 check (credit_func >= 0),
  dimensions jsonb not null default '{}'::jsonb,
  partner_type text check (partner_type in ('customer', 'vendor', 'employee')),
  partner_id uuid,
  tax_code text,
  memo text,
  check ((debit_txn = 0) <> (credit_txn = 0) or (debit_txn = 0 and credit_txn = 0 and debit_func + credit_func > 0)),
  check ((debit_func = 0) or (credit_func = 0)),
  -- A line's transaction and functional sides agree, and a non-zero amount has a functional value.
  check (not (debit_txn > 0 and credit_func > 0) and not (credit_txn > 0 and debit_func > 0)),
  check ((debit_txn + credit_txn = 0) or (debit_func + credit_func > 0)),
  unique (entry_id, line_no),
  foreign key (entry_id, company_id) references ledger.journal_entry (id, company_id),
  foreign key (account_id, company_id) references ledger.account (id, company_id)
);
create index on ledger.journal_line (account_id);
create index on ledger.journal_line (company_id, account_id);

-- Immutability: posted entries and their lines never change or disappear (spec 4.2 rule 2).
create or replace function ledger.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception 'ledger rows are immutable: post a reversal instead (%.%)', tg_table_schema, tg_table_name;
end $$;
create trigger journal_entry_immutable before update or delete on ledger.journal_entry
  for each row execute function ledger.forbid_change();
create trigger journal_line_immutable before update or delete on ledger.journal_line
  for each row execute function ledger.forbid_change();
create trigger journal_entry_no_truncate before truncate on ledger.journal_entry
  for each statement execute function ledger.forbid_change();
create trigger journal_line_no_truncate before truncate on ledger.journal_line
  for each statement execute function ledger.forbid_change();

-- Closed periods reject postings; the period must contain the accounting date. The period row is
-- locked FOR SHARE so a concurrent close waits for in-flight postings.
create or replace function ledger.check_period() returns trigger language plpgsql as $$
declare p record;
begin
  select * into p from ledger.period where id = new.period_id for share;
  if not found then
    raise exception 'period not found';
  end if;
  if p.company_id <> new.company_id then
    raise exception 'period belongs to another company';
  end if;
  if new.accounting_date < p.starts_on or new.accounting_date > p.ends_on then
    raise exception 'accounting date % is outside period % - %', new.accounting_date, p.starts_on, p.ends_on;
  end if;
  if p.status = 'closed' then
    raise exception 'period % - % is closed', p.starts_on, p.ends_on;
  end if;
  return new;
end $$;
create trigger journal_entry_period before insert on ledger.journal_entry
  for each row execute function ledger.check_period();

-- Lines can be added only in the transaction that created their entry: a posted entry never grows.
create or replace function ledger.check_line_same_txn() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from ledger.journal_entry where id = new.entry_id and created_txid = txid_current()) then
    raise exception 'lines can only be added while their entry is being posted';
  end if;
  return new;
end $$;
create trigger journal_line_same_txn before insert on ledger.journal_line
  for each row execute function ledger.check_line_same_txn();

-- The functional currency is fixed once a company has postings.
create or replace function ledger.check_settings_update() returns trigger language plpgsql as $$
begin
  if old.functional_currency <> new.functional_currency
     and exists (select 1 from ledger.journal_entry where company_id = old.company_id) then
    raise exception 'functional currency cannot change after postings exist';
  end if;
  return new;
end $$;
create trigger company_settings_guard before update on ledger.company_settings
  for each row execute function ledger.check_settings_update();

-- Balance: checked at commit for every entry that received lines in this transaction.
create or replace function ledger.check_balance() returns trigger language plpgsql as $$
declare
  f_diff numeric;
  ccy_count int;
  t_diff numeric;
  n int;
begin
  select count(*), sum(debit_func) - sum(credit_func), count(distinct txn_currency),
         sum(debit_txn) - sum(credit_txn)
    into n, f_diff, ccy_count, t_diff
    from ledger.journal_line where entry_id = new.entry_id;
  if n < 2 then
    raise exception 'journal entry % needs at least two lines', new.entry_id;
  end if;
  if f_diff <> 0 then
    raise exception 'journal entry % does not balance in functional currency (diff %)', new.entry_id, f_diff;
  end if;
  if ccy_count = 1 and t_diff <> 0 then
    raise exception 'journal entry % does not balance in transaction currency (diff %)', new.entry_id, t_diff;
  end if;
  return null;
end $$;
create constraint trigger journal_line_balanced after insert on ledger.journal_line
  deferrable initially deferred for each row execute function ledger.check_balance();

-- Entries without lines are caught at commit too.
create or replace function ledger.check_has_lines() returns trigger language plpgsql as $$
begin
  if not exists (select 1 from ledger.journal_line where entry_id = new.id) then
    raise exception 'journal entry % has no lines', new.id;
  end if;
  return null;
end $$;
create constraint trigger journal_entry_has_lines after insert on ledger.journal_entry
  deferrable initially deferred for each row execute function ledger.check_has_lines();

-- Period close cannot be undone by the runtime role: closed is final unless the owner reopens.
create or replace function ledger.check_period_update() returns trigger language plpgsql as $$
begin
  if old.status = 'closed' and new.status <> 'closed' then
    raise exception 'a closed period does not reopen automatically';
  end if;
  if old.starts_on <> new.starts_on or old.ends_on <> new.ends_on or old.company_id <> new.company_id then
    raise exception 'period dates are fixed';
  end if;
  return new;
end $$;
create trigger period_update_guard before update on ledger.period
  for each row execute function ledger.check_period_update();

-- RLS and grants: modules post only through ledger.post() running as erp4_app inside a command.
alter table ledger.account enable row level security;
alter table ledger.dimension enable row level security;
alter table ledger.dimension_value enable row level security;
alter table ledger.period enable row level security;
alter table ledger.company_settings enable row level security;
alter table ledger.series enable row level security;
alter table ledger.journal_entry enable row level security;
alter table ledger.journal_line enable row level security;
create policy tenant on ledger.account to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.dimension_value to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.dimension to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.period to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.company_settings to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.series to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.journal_entry to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on ledger.journal_line to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));

grant usage on schema ledger to erp4_app;
-- Rates are installation-wide reference data: tenants read them; the import job (owner/studio side) writes them.
grant select on ledger.currency, ledger.fx_rate to erp4_app;
grant select, insert on ledger.dimension_value to erp4_app;
grant select, insert, update on ledger.account, ledger.dimension, ledger.period, ledger.company_settings, ledger.series to erp4_app;
grant select, insert on ledger.journal_entry, ledger.journal_line to erp4_app;
