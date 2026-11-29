-- 0054: every migrated record shows its id in the previous system (29.11.2026). The link already
-- lives in mig.source_key (written by every import); screens read it as a column.
create index if not exists source_key_erp4 on mig.source_key (company_id, erp4_id);
