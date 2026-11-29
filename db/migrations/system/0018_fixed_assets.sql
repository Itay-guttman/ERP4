-- 0018: fixed assets (spec 6). Categories carry the accounts and useful life; a monthly run posts
-- straight-line depreciation (Dr expense / Cr accumulated depreciation), once per asset and month.
create schema if not exists fa;
grant usage on schema fa to erp4_app;

create table fa.category (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  useful_life_months numeric(20, 6) not null check (useful_life_months > 0 and useful_life_months = trunc(useful_life_months)),
  asset_account_id uuid not null,
  accumulated_account_id uuid not null,
  expense_account_id uuid not null,
  unique (id, company_id),
  foreign key (asset_account_id, company_id) references ledger.account (id, company_id),
  foreign key (accumulated_account_id, company_id) references ledger.account (id, company_id),
  foreign key (expense_account_id, company_id) references ledger.account (id, company_id)
);

create table fa.asset (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  tag text,
  category_id uuid not null,
  acquired_on date not null,
  cost numeric(20, 6) not null check (cost > 0),
  salvage numeric(20, 6) check (salvage >= 0),
  status text not null default 'active' check (status in ('active', 'disposed')),
  check (salvage is null or salvage < cost),
  unique (id, company_id),
  foreign key (category_id, company_id) references fa.category (id, company_id)
);

-- One row per asset and month; the journal entry is shared by the run's category.
create table fa.depreciation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  asset_id uuid not null,
  period char(7) not null check (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  amount numeric(20, 6) not null check (amount >= 0),
  journal_entry_id uuid,
  created_at timestamptz not null default now(),
  unique (asset_id, period),
  foreign key (asset_id, company_id) references fa.asset (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);
create or replace function fa.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception 'fa.depreciation rows are immutable';
end $$;
create trigger depreciation_immutable before update or delete on fa.depreciation for each row execute function fa.forbid_change();

-- Once an asset has depreciated, its cost basis is fixed (corrections: dispose and re-create).
create or replace function fa.guard_asset() returns trigger language plpgsql as $$
begin
  if (old.cost, old.salvage, old.acquired_on, old.category_id) is distinct from (new.cost, new.salvage, new.acquired_on, new.category_id)
     and exists (select 1 from fa.depreciation where asset_id = old.id) then
    raise exception 'cost, salvage, date and category are fixed once the asset has depreciated';
  end if;
  return new;
end $$;
create trigger asset_guard before update on fa.asset for each row execute function fa.guard_asset();

select core.tenant_table(t) from unnest(array['fa.category', 'fa.asset']::regclass[]) as t;
alter table fa.depreciation enable row level security;
create policy tenant on fa.depreciation to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on fa.depreciation to erp4_app;
