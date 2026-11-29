-- 0032: every print of a document. The first print is the original (מקור); later prints are copies.
create table core.print_log (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  form text not null,
  doc_id uuid not null,
  copy boolean not null,
  printed_by uuid not null,
  printed_at timestamptz not null default now()
);
create index on core.print_log (doc_id);
alter table core.print_log enable row level security;
create policy tenant on core.print_log to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert on core.print_log to erp4_app;
