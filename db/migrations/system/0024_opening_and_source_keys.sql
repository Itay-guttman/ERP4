-- 0024: migration opening balances and source keys (T40).
-- Opening documents: open customer invoices and vendor bills brought from the old system. They
-- are real documents (collectable, payable, aged) that post only control account vs. the opening
-- clearing account, never sales, purchases or VAT a second time.
alter table ar.invoice drop constraint invoice_doc_type_check;
alter table ar.invoice add constraint invoice_doc_type_check check (doc_type in ('tax_invoice', 'credit_note', 'opening'));
alter table ar.invoice add column source_doc_no text;
alter table ap.bill add column is_opening boolean not null default false;
alter table ap.bill add column source_doc_no text;

-- Each imported record's key in the source system: re-runs and delta sync go by key; a full
-- re-read that no longer contains a key reports it as missing (deleted in the source).
create table mig.source_key (
  company_id uuid not null references core.company (id),
  source text not null,
  target text not null,
  source_key text not null,
  erp4_id text,
  row_hash text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  changed_at timestamptz,
  primary key (company_id, source, target, source_key)
);
alter table mig.source_key enable row level security;
create policy tenant on mig.source_key to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on mig.source_key to erp4_app;
