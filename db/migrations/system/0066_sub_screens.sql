-- 0066: a screen's sub-screens (Priority's sub-levels) as the company arranges them: which show and
-- in what order. Keys are "<child screen>.<reference field>"; empty means every child, in order.
alter table ui.view add column child_order text[] not null default '{}',
                    add column child_hidden text[] not null default '{}';
