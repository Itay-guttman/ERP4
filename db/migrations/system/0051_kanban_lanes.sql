-- 0051: kanban columns in the company's order (dragged like Trello), per screen and group field.
-- Each entry is "<group field>=<value>" ("=" alone for the empty lane).
alter table ui.view add column lanes text[] not null default '{}' check (cardinality(lanes) <= 300);
