-- 0026: opening-balance hardening from the T40 review.
-- The opening clearing account is a setting, not "whatever has code 3990".
alter table ledger.company_settings add column opening_clearing_account_id uuid;
alter table ledger.company_settings
  add foreign key (opening_clearing_account_id, company_id) references ledger.account (id, company_id);
-- One opening invoice per customer and source document number.
create unique index invoice_opening_source_unique on ar.invoice (company_id, customer_id, source_doc_no)
  where doc_type = 'opening';
