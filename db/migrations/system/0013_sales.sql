-- 0013: sales orders (spec 6): order -> delivery (stock out at average cost: Dr COGS / Cr inventory)
-- -> tax invoice from delivered, not yet invoiced quantities.

create schema if not exists sales;

create table sales.settings (
  company_id uuid primary key references core.company (id),
  cogs_account_id uuid not null,
  foreign key (cogs_account_id, company_id) references ledger.account (id, company_id)
);

create table sales.doc_series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

create table sales.so (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  customer_id uuid not null,
  so_date date not null,
  currency char(3) not null references ledger.currency (code),
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id)
);

create table sales.so_line (
  id uuid primary key default gen_random_uuid(),
  so_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  item_id uuid not null,
  warehouse_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  unit_price numeric(20, 6) not null check (unit_price >= 0),
  tax_code text not null,
  unique (so_id, line_no),
  unique (id, company_id),
  foreign key (so_id, company_id) references sales.so (id, company_id),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id)
);

create table sales.delivery (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  so_id uuid not null,
  delivery_date date not null,
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (so_id, company_id) references sales.so (id, company_id)
);

create table sales.delivery_line (
  id uuid primary key default gen_random_uuid(),
  delivery_id uuid not null,
  company_id uuid not null,
  so_line_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  cost_func numeric(20, 6) not null check (cost_func >= 0),
  foreign key (delivery_id, company_id) references sales.delivery (id, company_id),
  foreign key (so_line_id, company_id) references sales.so_line (id, company_id)
);
create index on sales.delivery_line (so_line_id);

-- Which delivered quantities each invoice billed.
create table sales.invoice_link (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  invoice_id uuid not null,
  so_line_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  operation_key text not null,
  request_hash text not null,
  foreign key (invoice_id, company_id) references ar.invoice (id, company_id),
  foreign key (so_line_id, company_id) references sales.so_line (id, company_id)
);
create index on sales.invoice_link (so_line_id);
create index on sales.invoice_link (company_id, operation_key);

create or replace function sales.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger so_line_immutable before update or delete on sales.so_line for each row execute function sales.forbid_change();
create trigger delivery_immutable before update or delete on sales.delivery for each row execute function sales.forbid_change();
create trigger delivery_line_immutable before update or delete on sales.delivery_line for each row execute function sales.forbid_change();
create trigger invoice_link_immutable before update or delete on sales.invoice_link for each row execute function sales.forbid_change();

do $$
declare t text;
begin
  foreach t in array array['sales.settings', 'sales.doc_series', 'sales.so', 'sales.so_line', 'sales.delivery', 'sales.delivery_line', 'sales.invoice_link'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema sales to erp4_app;
grant select, insert, update on sales.settings, sales.doc_series to erp4_app;
grant select, insert on sales.so, sales.so_line, sales.delivery, sales.delivery_line, sales.invoice_link to erp4_app;
