-- 0033: list prices on items. Order lines start from them; the price on the line is what counts.
alter table inv.item add column sale_price numeric(20,6) check (sale_price >= 0),
                     add column purchase_price numeric(20,6) check (purchase_price >= 0);
