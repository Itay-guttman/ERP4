-- 0025: how a customer paid (unified file D120 field 1306; cheque details for 1307-1311).
alter table ar.receipt add column payment_method text not null default 'bank_transfer'
  check (payment_method in ('cash', 'cheque', 'credit_card', 'bank_transfer', 'standing_order', 'other'));
alter table ar.receipt add column cheque jsonb;
