-- 0037: an automation reacts only to what happens after it is saved, never to old history.
alter table auto.flow add column since_seq bigint not null default 0;

drop function auto.active_flows();
create function auto.active_flows()
returns table (id uuid, company_id uuid, owner_id uuid, scope text, trigger text, last_daily date, since_seq bigint)
language sql security definer set search_path = auto, pg_temp as $$
  select f.id, f.company_id, f.owner_id, f.scope, f.trigger, f.last_daily, f.since_seq from auto.flow f where f.enabled;
$$;
revoke all on function auto.active_flows() from public;
grant execute on function auto.active_flows() to erp4_app;

create or replace function auto.latest_seq()
returns bigint language sql security definer set search_path = audit, pg_temp as $$
  select coalesce(max(seq), 0) from audit.command_log;
$$;
revoke all on function auto.latest_seq() from public;
grant execute on function auto.latest_seq() to erp4_app;
