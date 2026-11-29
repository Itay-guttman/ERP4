-- reg-il 0003: checks of vendors' allocation numbers with the ITA (customer side, §5).
create table regil.bill_check (
  bill_id uuid primary key,
  company_id uuid not null references core.company (id),
  allocation_number text not null,
  status text not null check (status in ('verified', 'mismatch', 'not_found', 'error')),
  differences jsonb,
  response jsonb,
  checked_by uuid not null,
  checked_at timestamptz not null default now(),
  foreign key (bill_id, company_id) references ap.bill (id, company_id)
);
alter table regil.bill_check enable row level security;
create policy tenant on regil.bill_check to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on regil.bill_check to erp4_app;
