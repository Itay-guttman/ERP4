-- 0059: platform billing amounts keep each currency's own decimals (Gulf dinars have 3, the yen
-- has 0): plain numeric keeps the scale the provider's amount came with (29.11.2026).
alter table billing.invoice
  alter column amount type numeric,
  alter column tax type numeric,
  alter column refunded type numeric;
alter table billing.refund alter column amount type numeric;
