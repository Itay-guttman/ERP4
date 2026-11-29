-- 0008: tax codes and accounts receivable (spec 6, 8.1). AR owns schema ar and posts only
-- through ledger.post(). Posted documents are immutable; corrections are credit notes.

create schema if not exists tax;
create schema if not exists ar;

-- Dated tax codes: rates are configuration with a source, never constants (invariant 10).
create table tax.tax_code (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  code text not null,
  kind text not null check (kind in ('output', 'input', 'exempt', 'zero')),
  rate numeric(9, 4) not null check (rate >= 0 and rate < 100),
  valid_from date not null,
  valid_to date,
  gl_account_id uuid,
  source_url text not null,
  unique (company_id, code, valid_from),
  foreign key (gl_account_id, company_id) references ledger.account (id, company_id)
);

create table ar.settings (
  company_id uuid primary key references core.company (id),
  ar_account_id uuid not null,
  ar_foreign_account_id uuid not null,
  sales_account_id uuid not null,
  output_vat_account_id uuid not null,
  foreign key (ar_account_id, company_id) references ledger.account (id, company_id),
  foreign key (ar_foreign_account_id, company_id) references ledger.account (id, company_id),
  foreign key (sales_account_id, company_id) references ledger.account (id, company_id),
  foreign key (output_vat_account_id, company_id) references ledger.account (id, company_id)
);

create table ar.customer (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  code text not null,
  name_he text not null,
  name_en text not null,
  vat_id text,
  is_licensed_dealer boolean not null default true,
  currency char(3) not null references ledger.currency (code),
  terms_days int not null default 30 check (terms_days between 0 and 365),
  credit_limit numeric(20, 6),
  created_at timestamptz not null default now(),
  unique (company_id, code),
  unique (id, company_id)
);

create table ar.invoice (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_type text not null check (doc_type in ('tax_invoice', 'credit_note')), -- 320 invoice-receipt arrives with payment capture
  doc_no bigint not null,
  customer_id uuid not null,
  issue_date date not null,
  due_date date not null,
  currency char(3) not null references ledger.currency (code),
  rate numeric(20, 10) not null check (rate > 0),
  subtotal numeric(20, 6) not null,
  vat_amount numeric(20, 6) not null,
  total numeric(20, 6) not null check (total >= 0),
  total_func numeric(20, 6) not null,
  credit_of_id uuid,
  journal_entry_id uuid not null,
  allocation_status text not null default 'not_required'
    check (allocation_status in ('not_required', 'pending', 'allocated', 'refused')),
  allocation_number text,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_type, doc_no),
  unique (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id),
  foreign key (credit_of_id, company_id) references ar.invoice (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);

create table ar.invoice_line (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null,
  company_id uuid not null,
  line_no int not null,
  description text not null,
  quantity numeric(20, 6) not null check (quantity > 0),
  unit_price numeric(20, 6) not null check (unit_price >= 0),
  tax_code text not null,
  tax_rate numeric(9, 4) not null,
  line_net numeric(20, 6) not null,
  line_vat numeric(20, 6) not null,
  unique (invoice_id, line_no),
  foreign key (invoice_id, company_id) references ar.invoice (id, company_id)
);

create table ar.receipt (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  customer_id uuid not null,
  receipt_date date not null,
  currency char(3) not null references ledger.currency (code),
  rate numeric(20, 10) not null check (rate > 0),
  amount numeric(20, 6) not null check (amount > 0),
  -- Functional value of the part booked on account (not allocated at receipt time).
  unallocated_func numeric(20, 6) not null default 0,
  bank_account_id uuid not null,
  journal_entry_id uuid not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (id, company_id),
  foreign key (customer_id, company_id) references ar.customer (id, company_id),
  foreign key (bank_account_id, company_id) references ledger.account (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);

-- AR's own gapless numbering (modules never write ledger tables, invariant 1).
create table ar.doc_series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

-- Settlement of invoices by receipts and credit notes (open items).
create table ar.allocation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  invoice_id uuid not null,
  receipt_id uuid,
  credit_note_id uuid,
  amount numeric(20, 6) not null check (amount > 0),
  amount_func_at_invoice numeric(20, 6) not null,
  -- Set only for later applications of on-account money: the functional value removed at the receipt rate.
  amount_func_at_receipt numeric(20, 6),
  applied_on date not null,
  operation_key text,
  created_at timestamptz not null default now(),
  unique (company_id, operation_key),
  check ((receipt_id is null) <> (credit_note_id is null)),
  foreign key (invoice_id, company_id) references ar.invoice (id, company_id),
  foreign key (receipt_id, company_id) references ar.receipt (id, company_id),
  foreign key (credit_note_id, company_id) references ar.invoice (id, company_id)
);
create index on ar.allocation (invoice_id);

-- Posted documents are immutable, except the allocation-number fields set by the regulation pack.
create or replace function ar.guard_invoice_update() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - 'allocation_status' - 'allocation_number')
     is distinct from (to_jsonb(old) - 'allocation_status' - 'allocation_number') then
    raise exception 'posted invoices are immutable: issue a credit note';
  end if;
  return new;
end $$;
create trigger invoice_immutable before update on ar.invoice
  for each row execute function ar.guard_invoice_update();
create or replace function ar.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger invoice_no_delete before delete on ar.invoice for each row execute function ar.forbid_change();
create trigger invoice_line_immutable before update or delete on ar.invoice_line for each row execute function ar.forbid_change();
create trigger receipt_immutable before update or delete on ar.receipt for each row execute function ar.forbid_change();
create trigger allocation_immutable before update or delete on ar.allocation for each row execute function ar.forbid_change();

do $$
declare t text;
begin
  foreach t in array array['tax.tax_code', 'ar.settings', 'ar.doc_series', 'ar.customer', 'ar.invoice', 'ar.invoice_line', 'ar.receipt', 'ar.allocation'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema tax, ar to erp4_app;
grant select, insert on tax.tax_code to erp4_app;
grant select, insert, update on ar.settings, ar.customer, ar.doc_series to erp4_app;
grant select, insert on ar.invoice_line, ar.receipt, ar.allocation to erp4_app;
grant select, insert, update on ar.invoice to erp4_app;
