-- 0035: hide what a company does not use: columns on a screen, and modules in the menu (view
-- 'menu'). Hiding never deletes: data, required fields in forms, and posting rules stay.
alter table ui.view add column hidden text[] not null default '{}' check (cardinality(hidden) <= 200);
