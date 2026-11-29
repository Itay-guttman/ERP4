-- 0041: integration rules (review T44, 29.11.2026). A WhatsApp number belongs to one company;
-- an inbound message counts once (Meta retries); the worker functions are not callable by people.
create unique index whatsapp_phone_number_unique on intg.whatsapp (phone_number_id);
create unique index wa_message_wa_id_unique on intg.wa_message (company_id, wa_id) where wa_id is not null;

create or replace function intg.wa_inbound(p_company uuid, p_peer text, p_body text, p_wa_id text)
returns void language sql security definer set search_path = intg, pg_temp as $$
  insert into intg.wa_message (company_id, direction, peer, body, wa_id) values (p_company, 'in', p_peer, p_body, p_wa_id)
  on conflict (company_id, wa_id) where wa_id is not null do nothing;
$$;

-- Whether another company already connected this number (without revealing which).
create or replace function intg.wa_number_taken(p_phone text, p_company uuid)
returns boolean language sql stable security definer set search_path = intg, pg_temp as $$
  select exists (select 1 from intg.whatsapp where phone_number_id = p_phone and company_id <> p_company);
$$;
revoke all on function intg.wa_number_taken(text, uuid) from public;
grant execute on function intg.wa_number_taken(text, uuid) to erp4_app;
