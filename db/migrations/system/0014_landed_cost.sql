-- 0014: landed cost (spec 6 purchasing: import files). Freight, customs and insurance are
-- allocated to receipt lines by value: the part still in stock raises its cost, the part
-- already sold goes to COGS. The cost itself is billed through AP to a clearing account.

alter table purch.receipt_line add constraint receipt_line_id_company unique (id, company_id);

create table purch.landed_cost (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  cost_date date not null,
  amount numeric(20, 6) not null check (amount > 0),
  clearing_account_id uuid not null,
  to_inventory numeric(20, 6) not null check (to_inventory >= 0),
  to_cogs numeric(20, 6) not null check (to_cogs >= 0),
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (clearing_account_id, company_id) references ledger.account (id, company_id),
  check (to_inventory + to_cogs = amount)
);

create table purch.landed_cost_line (
  id uuid primary key default gen_random_uuid(),
  landed_cost_id uuid not null,
  company_id uuid not null,
  receipt_line_id uuid not null,
  allocated numeric(20, 6) not null check (allocated >= 0),
  to_inventory numeric(20, 6) not null check (to_inventory >= 0),
  check (to_inventory <= allocated),
  unique (landed_cost_id, receipt_line_id),
  foreign key (landed_cost_id, company_id) references purch.landed_cost (id, company_id),
  foreign key (receipt_line_id, company_id) references purch.receipt_line (id, company_id)
);

create trigger landed_cost_immutable before update or delete on purch.landed_cost for each row execute function purch.forbid_change();
create trigger landed_cost_line_immutable before update or delete on purch.landed_cost_line for each row execute function purch.forbid_change();

alter table purch.landed_cost enable row level security;
alter table purch.landed_cost_line enable row level security;
create policy tenant on purch.landed_cost to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
create policy tenant on purch.landed_cost_line to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on purch.landed_cost, purch.landed_cost_line to erp4_app;
