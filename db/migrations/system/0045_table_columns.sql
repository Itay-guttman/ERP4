-- 0045: table columns (29.11.2026). Each screen remembers, for the company, the order of its
-- columns (dragged in the header; the first column stays first) and their widths (dragged at
-- the header's edge, like Excel).
alter table ui.view add column col_order text[] not null default '{}' check (cardinality(col_order) <= 300);
alter table ui.view add column widths jsonb not null default '{}' check (jsonb_typeof(widths) = 'object');
