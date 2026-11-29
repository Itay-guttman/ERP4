-- 0010: bank statements and reconciliation (spec 6, cash & bank).
-- Statement lines are imported facts; a match links a line to one ledger line on the same bank account.

create schema if not exists bank;

create table bank.statement (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  bank_account_id uuid not null,
  currency char(3) not null references ledger.currency (code),
  period_start date not null,             -- first value date covered
  statement_date date not null,           -- last value date covered
  is_first boolean not null default false, -- the reconciliation starting point for this account
  opening_balance numeric(20, 6) not null,
  closing_balance numeric(20, 6) not null,
  source_hash text not null,  -- hash of the normalized lines, not of the raw file
  imported_by uuid not null,
  imported_at timestamptz not null default now(),
  check (period_start <= statement_date),
  unique (company_id, bank_account_id, source_hash),
  unique (id, company_id),
  foreign key (bank_account_id, company_id) references ledger.account (id, company_id)
);

create table bank.statement_line (
  id uuid primary key default gen_random_uuid(),
  statement_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  value_date date not null,
  amount numeric(20, 6) not null check (amount <> 0), -- positive = money in
  description text not null,
  reference text,
  unique (statement_id, line_no),
  unique (id, company_id),
  foreign key (statement_id, company_id) references bank.statement (id, company_id)
);

-- Lets other tables reference a ledger line together with its company.
alter table ledger.journal_line add constraint journal_line_id_company unique (id, company_id);

create table bank.match (
  statement_line_id uuid primary key,
  company_id uuid not null,
  journal_line_id uuid not null unique,
  method text not null check (method in ('auto', 'manual')),
  foreign key (journal_line_id, company_id) references ledger.journal_line (id, company_id),
  matched_by uuid not null,
  matched_at timestamptz not null default now(),
  foreign key (statement_line_id, company_id) references bank.statement_line (id, company_id)
);

create or replace function bank.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger statement_immutable before update or delete on bank.statement for each row execute function bank.forbid_change();
create trigger statement_line_immutable before update or delete on bank.statement_line for each row execute function bank.forbid_change();

-- A match in a closed period cannot be undone.
create or replace function bank.guard_unmatch() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from ledger.journal_line jl
      join ledger.journal_entry je on je.id = jl.entry_id
      join ledger.period p on p.id = je.period_id
     where jl.id = old.journal_line_id and p.status = 'closed'
  ) then
    raise exception 'cannot unmatch a line in a closed period';
  end if;
  return old;
end $$;
create trigger match_unmatch_guard before delete on bank.match for each row execute function bank.guard_unmatch();

do $$
declare t text;
begin
  foreach t in array array['bank.statement', 'bank.statement_line', 'bank.match'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema bank to erp4_app;
grant select, insert on bank.statement, bank.statement_line to erp4_app;
-- Matches can be undone (unmatch) before a period closes; they never touch the ledger.
grant select, insert, delete on bank.match to erp4_app;
