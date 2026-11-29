-- 0031: added columns (ui.custom_field) on core master data and orders. Posted documents
-- (invoices, bills, receipts, deliveries) stay immutable and take no added columns.
alter table ar.customer add column custom jsonb not null default '{}';
alter table ap.vendor add column custom jsonb not null default '{}';
alter table inv.item add column custom jsonb not null default '{}';
alter table inv.warehouse add column custom jsonb not null default '{}';
alter table sales.so add column custom jsonb not null default '{}';
alter table purch.po add column custom jsonb not null default '{}';
grant update (custom) on sales.so, purch.po to erp4_app;
