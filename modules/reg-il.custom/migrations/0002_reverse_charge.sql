-- reg-il 0002: reverse charge is the fourth decision after a refusal.
alter table regil.allocation drop constraint allocation_decision_check;
alter table regil.allocation add constraint allocation_decision_check check (decision in ('cancel', 'continue', 'hearing', 'reverse_charge'));
