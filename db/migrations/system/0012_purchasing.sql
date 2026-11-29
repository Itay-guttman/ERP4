-- 0012: purchasing (spec 6): purchase orders, goods receipts into stock (Dr inventory / Cr GRNI),
-- and three-way match of vendor bills against PO and receipts, clearing GRNI with price variance.

create schema if not exists purch;

create table purch.settings (
  company_id uuid primary key references core.company (id),
  grni_account_id uuid not null,
  price_variance_account_id uuid not null,
  price_tolerance_pct numeric(9, 4) not null default 5 check (price_tolerance_pct >= 0),
  foreign key (grni_account_id, company_id) references ledger.account (id, company_id),
  foreign key (price_variance_account_id, company_id) references ledger.account (id, company_id)
);

create table purch.doc_series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

create table purch.po (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  vendor_id uuid not null,
  po_date date not null,
  currency char(3) not null references ledger.currency (code),
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id)
);

create table purch.po_line (
  id uuid primary key default gen_random_uuid(),
  po_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  item_id uuid not null,
  warehouse_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  unit_price numeric(20, 6) not null check (unit_price >= 0),
  unique (po_id, line_no),
  unique (id, company_id),
  foreign key (po_id, company_id) references purch.po (id, company_id),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id)
);

create table purch.receipt (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  po_id uuid not null,
  receipt_date date not null,
  rate numeric(20, 10) not null check (rate > 0),
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (po_id, company_id) references purch.po (id, company_id)
);

create table purch.receipt_line (
  id uuid primary key default gen_random_uuid(),
  receipt_id uuid not null,
  company_id uuid not null,
  po_line_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  value_func numeric(20, 6) not null check (value_func >= 0),
  foreign key (receipt_id, company_id) references purch.receipt (id, company_id),
  foreign key (po_line_id, company_id) references purch.po_line (id, company_id)
);
create index on purch.receipt_line (po_line_id);

-- Bill lines matched to PO lines: quantity, and the receipt value cleared from GRNI.
create table purch.match (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  bill_id uuid not null,
  po_line_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  grni_value_func numeric(20, 6) not null check (grni_value_func >= 0),
  bill_value_func numeric(20, 6) not null,
  created_at timestamptz not null default now(),
  foreign key (bill_id, company_id) references ap.bill (id, company_id),
  foreign key (po_line_id, company_id) references purch.po_line (id, company_id)
);
create index on purch.match (po_line_id);

-- One row per matched bill: the request hash makes a retry with a different payload a conflict.
create table purch.bill_match (
  bill_id uuid primary key,
  company_id uuid not null,
  operation_key text not null,
  request_hash text not null,
  unique (company_id, operation_key),
  foreign key (bill_id, company_id) references ap.bill (id, company_id)
);

create or replace function purch.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger po_line_immutable before update or delete on purch.po_line for each row execute function purch.forbid_change();
create trigger receipt_immutable before update or delete on purch.receipt for each row execute function purch.forbid_change();
create trigger receipt_line_immutable before update or delete on purch.receipt_line for each row execute function purch.forbid_change();
create trigger match_immutable before update or delete on purch.match for each row execute function purch.forbid_change();

do $$
declare t text;
begin
  foreach t in array array['purch.settings', 'purch.doc_series', 'purch.po', 'purch.po_line', 'purch.receipt', 'purch.receipt_line', 'purch.match', 'purch.bill_match'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema purch to erp4_app;
grant select, insert, update on purch.settings, purch.doc_series to erp4_app;
grant select, insert on purch.po, purch.po_line, purch.receipt, purch.receipt_line, purch.match, purch.bill_match to erp4_app;
