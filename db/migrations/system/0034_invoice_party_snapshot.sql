-- 0034: an issued invoice keeps the customer's name and VAT number as they were at issue, so a
-- reprinted copy always matches the original (and the ITA allocation request), even after the
-- customer card is edited.
alter table ar.invoice add column customer_name text, add column customer_vat_id text;

create or replace function ar.snapshot_customer() returns trigger language plpgsql as $$
begin
  if new.customer_name is null then
    select c.name_he, c.vat_id into new.customer_name, new.customer_vat_id
      from ar.customer c where c.id = new.customer_id;
  end if;
  return new;
end $$;
create trigger invoice_party_snapshot before insert on ar.invoice
  for each row execute function ar.snapshot_customer();

-- Existing invoices: fill once (the immutability trigger is paused for this backfill only).
alter table ar.invoice disable trigger invoice_immutable;
update ar.invoice i set customer_name = c.name_he, customer_vat_id = c.vat_id
  from ar.customer c where c.id = i.customer_id and i.customer_name is null;
alter table ar.invoice enable trigger invoice_immutable;
