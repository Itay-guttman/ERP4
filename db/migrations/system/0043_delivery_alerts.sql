-- 0043: a webhook delivery that finally fails tells the webhook's owner (review T44, 29.11.2026).
create or replace function intg.mark_delivery(p_id bigint, p_ok boolean, p_status int, p_error text)
returns void language plpgsql security definer set search_path = intg, pg_temp as $$
declare d record;
begin
  update intg.delivery set attempts = attempts + 1, last_status = p_status, last_error = p_error,
    status = case when p_ok then 'delivered' when attempts + 1 >= 10 then 'failed' else 'pending' end,
    delivered_at = case when p_ok then now() end,
    next_at = now() + least(interval '1 minute' * power(2, attempts), interval '6 hours')
   where id = p_id
   returning status, company_id, webhook_id into d;
  if d.status = 'failed' then
    insert into core.notification (company_id, user_id, text)
    select w.company_id, w.created_by,
           left('הוובהוק "' || w.name || '" נכשל 10 פעמים והפסיק לנסות לשלוח אירוע (' || coalesce(p_error, 'שגיאה') || ')', 1000)
      from intg.webhook w where w.id = d.webhook_id;
  end if;
end;
$$;
