-- 0042: contract periods (review T44, 29.11.2026). Periods count from the start date (period n
-- starts start + n months), so month ends never drift (31.01 -> 28.02 -> 31.03); a contract that
-- ended keeps a closing bill for usage of its last period.
alter table sub.contract add column bill_index int not null default 0 check (bill_index >= 0);
alter table sub.contract add column closed boolean not null default false;
update sub.contract k set bill_index = greatest(0, (
  (extract(year from age(k.next_bill_date, k.start_date)) * 12 + extract(month from age(k.next_bill_date, k.start_date)))::int
  / case k.period when 'monthly' then 1 when 'quarterly' then 3 else 12 end));
