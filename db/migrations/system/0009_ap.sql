-- 0009: accounts payable (spec 6, 8.1). Mirrors AR's hardened patterns: own numbering,
-- dated allocations with closing settlement shares, operation keys, immutability, RLS.

create schema if not exists ap;

-- Allocation-number thresholds (amount before VAT), verified 28.11.2026 at gov.il.
create table tax.allocation_threshold (
  valid_from date primary key,
  amount numeric(20, 6) not null,
  source_url text not null
);
insert into tax.allocation_threshold (valid_from, amount, source_url) values
  ('2024-05-05', 25000, 'https://www.gov.il/he/pages/pa240525-1'),
  ('2025-01-01', 20000, 'https://www.gov.il/he/pages/pa240525-1'),
  ('2026-01-01', 10000, 'https://www.gov.il/he/pages/pa240525-1'),
  ('2026-06-01', 5000, 'https://www.gov.il/he/pages/pa240525-1');

-- Withholding when a vendor has no valid certificate. Rate is [VERIFY] (IL-Q4): secondary sources only.
create table tax.withholding_default (
  country char(2) not null,
  valid_from date not null,
  rate numeric(9, 4) not null check (rate >= 0 and rate < 100),
  source_url text not null,
  verified boolean not null default false,
  primary key (country, valid_from)
);
insert into tax.withholding_default (country, valid_from, rate, source_url, verified) values
  ('IL', '2000-01-01', 30, 'VERIFY: docs/regulation/il/OPEN-QUESTIONS.md IL-Q4', false);

create table ap.settings (
  company_id uuid primary key references core.company (id),
  ap_account_id uuid not null,
  ap_foreign_account_id uuid not null,
  input_vat_account_id uuid not null,
  nondeductible_vat_account_id uuid not null,
  withholding_account_id uuid not null,
  foreign key (ap_account_id, company_id) references ledger.account (id, company_id),
  foreign key (ap_foreign_account_id, company_id) references ledger.account (id, company_id),
  foreign key (input_vat_account_id, company_id) references ledger.account (id, company_id),
  foreign key (nondeductible_vat_account_id, company_id) references ledger.account (id, company_id),
  foreign key (withholding_account_id, company_id) references ledger.account (id, company_id)
);

create table ap.doc_series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

create table ap.vendor (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  code text not null,
  name_he text not null,
  name_en text not null,
  vat_id text,
  currency char(3) not null references ledger.currency (code),
  terms_days int not null default 30 check (terms_days between 0 and 365),
  -- exempt: never withhold; certificate: use the rate below while valid; subject: default rate otherwise.
  -- Required, no default: an unset status must never mean "do not withhold".
  withholding_status text not null check (withholding_status in ('exempt', 'certificate', 'subject')),
  withholding_rate numeric(9, 4) check (withholding_rate >= 0 and withholding_rate < 100),
  withholding_valid_until date,
  created_at timestamptz not null default now(),
  unique (company_id, code),
  unique (id, company_id)
);

create table ap.bill (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  vendor_id uuid not null,
  vendor_invoice_no text not null,
  bill_date date not null,
  due_date date not null,
  currency char(3) not null references ledger.currency (code),
  rate numeric(20, 10) not null check (rate > 0),
  subtotal numeric(20, 6) not null,
  vat_amount numeric(20, 6) not null,
  total numeric(20, 6) not null check (total > 0),
  total_func numeric(20, 6) not null,
  allocation_number text,
  vat_deductible boolean not null,
  operation_key text not null,
  request_hash text not null,
  journal_entry_id uuid not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, vendor_id, vendor_invoice_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);

create table ap.bill_line (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  description text not null,
  expense_account_id uuid not null,
  amount numeric(20, 6) not null check (amount > 0),
  tax_code text not null,
  tax_rate numeric(9, 4) not null,
  line_vat numeric(20, 6) not null,
  unique (bill_id, line_no),
  foreign key (bill_id, company_id) references ap.bill (id, company_id),
  foreign key (expense_account_id, company_id) references ledger.account (id, company_id)
);

create table ap.payment (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  vendor_id uuid not null,
  payment_date date not null,
  currency char(3) not null references ledger.currency (code),
  rate numeric(20, 10) not null check (rate > 0),
  gross numeric(20, 6) not null check (gross > 0),
  withholding numeric(20, 6) not null default 0 check (withholding >= 0),
  withholding_rate numeric(9, 4) not null default 0,
  withholding_source text not null default 'none'
    check (withholding_source in ('none', 'certificate', 'default', 'default_unverified')),
  realized_fx numeric(20, 6) not null default 0,
  bank_account_id uuid not null,
  operation_key text not null,
  request_hash text not null,
  journal_entry_id uuid not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (bank_account_id, company_id) references ledger.account (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);

create table ap.allocation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  bill_id uuid not null,
  payment_id uuid not null,
  amount numeric(20, 6) not null check (amount > 0),
  amount_func_at_bill numeric(20, 6) not null,
  vat_share numeric(20, 6) not null default 0 check (vat_share >= 0),
  applied_on date not null,
  created_at timestamptz not null default now(),
  foreign key (bill_id, company_id) references ap.bill (id, company_id),
  foreign key (payment_id, company_id) references ap.payment (id, company_id)
);
create index on ap.allocation (bill_id);

create or replace function ap.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger bill_immutable before update or delete on ap.bill for each row execute function ap.forbid_change();
create trigger bill_line_immutable before update or delete on ap.bill_line for each row execute function ap.forbid_change();
create trigger payment_immutable before update or delete on ap.payment for each row execute function ap.forbid_change();
create trigger allocation_immutable before update or delete on ap.allocation for each row execute function ap.forbid_change();

do $$
declare t text;
begin
  foreach t in array array['ap.settings', 'ap.doc_series', 'ap.vendor', 'ap.bill', 'ap.bill_line', 'ap.payment', 'ap.allocation'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema ap to erp4_app;
grant select on tax.allocation_threshold, tax.withholding_default to erp4_app;
grant select, insert, update on ap.settings, ap.vendor, ap.doc_series to erp4_app;
grant select, insert on ap.bill, ap.bill_line, ap.payment, ap.allocation to erp4_app;
