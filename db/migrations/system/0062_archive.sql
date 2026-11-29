-- 0062: the archive of documents and journal entries from the previous system (29.11.2026).
-- Read only, for history: customers' and vendors' past invoices, receipts and credit notes, and
-- every journal line, as the old system issued them. Nothing here posts to the books or to VAT
-- (it was reported from the old system). Each row keeps its number and key in the old system;
-- loading the same file again (or the next wave) updates rows instead of adding them.
create schema if not exists arch;
grant usage on schema arch to erp4_app;

create table arch.document (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  source text not null,
  doc_type text not null,
  doc_type_name text,
  number text not null,
  doc_date date,
  party_key text,
  party_name text,
  customer_id uuid references ar.customer (id),
  vendor_id uuid references ap.vendor (id),
  vat_id text,
  currency text,
  amount_before_vat numeric,
  vat numeric,
  total numeric,
  line_count int not null default 0,
  loaded_at timestamptz not null default now(),
  unique (company_id, source, doc_type, number)
);
create index on arch.document (company_id, customer_id);
create index on arch.document (company_id, vendor_id);
create index on arch.document (company_id, doc_date);
select core.tenant_table('arch.document', true);

create table arch.document_line (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  document_id uuid not null references arch.document (id) on delete cascade,
  line_no int not null,
  item_key text,
  description text,
  quantity numeric,
  unit_price numeric,
  line_total numeric,
  unique (document_id, line_no)
);
select core.tenant_table('arch.document_line', true);

create table arch.journal_line (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  source text not null,
  entry_no text not null,
  line_no int not null,
  entry_date date,
  value_date date,
  account_key text not null,
  account_id uuid references ledger.account (id),
  customer_id uuid references ar.customer (id),
  vendor_id uuid references ap.vendor (id),
  debit numeric not null default 0,
  credit numeric not null default 0,
  currency text,
  foreign_amount numeric,
  reference text,
  details text,
  loaded_at timestamptz not null default now(),
  unique (company_id, source, entry_no, line_no)
);
create index on arch.journal_line (company_id, account_id);
create index on arch.journal_line (company_id, customer_id);
create index on arch.journal_line (company_id, vendor_id);
create index on arch.journal_line (company_id, entry_date);
select core.tenant_table('arch.journal_line', true);
