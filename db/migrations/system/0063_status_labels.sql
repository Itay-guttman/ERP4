-- 0063: the company's own names and colours for built-in status labels (29.11.2026). Built-in
-- statuses keep their values (the system acts on them); only how each one reads and its colour
-- change: { "<field>": { "<value>": { "he": "...", "en": "...", "color": "green" } } }.
alter table ui.view add column labels jsonb not null default '{}' check (jsonb_typeof(labels) = 'object');
