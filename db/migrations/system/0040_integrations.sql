-- 0040: integrations (Itay, 29.11.2026). Outbound webhooks carry every change to another system
-- (Engini first: one webhook into Engini connects ERP4 to its whole catalog of apps); inbound,
-- systems call the API with a token. WhatsApp through the official Business Cloud API: send
-- messages and documents, receive messages on a signed webhook. Secrets are sealed.
create schema if not exists intg;
grant usage on schema intg to erp4_app;

create table intg.webhook (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  name text not null check (length(name) between 1 and 120),
  provider text not null default 'custom' check (provider in ('engini', 'custom')),
  url text not null check (url ~ '^https://' and length(url) <= 1000),
  -- Screens whose changes are sent ('sales.so', 'ar.invoice'...); empty = every change.
  scopes text[] not null default '{}',
  secret_sealed text not null,
  enabled boolean not null default true,
  since_seq bigint not null default 0,
  created_by uuid not null,
  created_at timestamptz not null default now()
);
select core.tenant_table('intg.webhook', true);

create table intg.delivery (
  id bigint generated always as identity primary key,
  company_id uuid not null references core.company (id),
  webhook_id uuid not null references intg.webhook (id) on delete cascade,
  event_seq bigint not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts int not null default 0,
  last_status int,
  last_error text,
  next_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (webhook_id, event_seq)
);
create index on intg.delivery (status, next_at);
alter table intg.delivery enable row level security;
create policy tenant on intg.delivery to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on intg.delivery to erp4_app;

create table intg.whatsapp (
  company_id uuid primary key references core.company (id),
  phone_number_id text not null check (phone_number_id ~ '^[0-9]{5,30}$'),
  business_account_id text check (business_account_id ~ '^[0-9]{5,30}$'),
  token_sealed text not null,
  app_secret_sealed text,
  verify_token text not null check (length(verify_token) between 16 and 100),
  api_version text not null default 'v21.0' check (api_version ~ '^v[0-9]{1,3}\.[0-9]$'),
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
select core.tenant_table('intg.whatsapp');

create table intg.wa_message (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  direction text not null check (direction in ('in', 'out')),
  peer text not null check (peer ~ '^[0-9]{6,20}$'),
  body text,
  template text,
  wa_id text,
  status text,
  form text,
  record_id text,
  created_by uuid,
  created_at timestamptz not null default now()
);
create index on intg.wa_message (company_id, created_at desc);
select core.tenant_table('intg.wa_message');

-- The worker and the WhatsApp webhook have no user session.
create table intg.cursor (id int primary key default 1 check (id = 1), seq bigint not null default 0);
insert into intg.cursor (seq) select coalesce(max(seq), 0) from audit.command_log;

create or replace function intg.next_events(p_limit int)
returns table (seq bigint, company_id uuid, command text, entity text, record_id text, after jsonb, ts timestamptz)
language sql security definer set search_path = intg, audit, pg_temp as $$
  select l.seq, l.company_id, l.command, l.entity, l.record_id, l.after, l.ts from audit.command_log l
   where l.seq > (select c.seq from intg.cursor c)
     and l.company_id in (select w.company_id from intg.webhook w where w.enabled)
   order by l.seq limit p_limit;
$$;
create or replace function intg.advance(p_seq bigint)
returns void language sql security definer set search_path = intg, audit, pg_temp as $$
  update intg.cursor set seq = greatest(seq, coalesce(p_seq, (select max(seq) from audit.command_log), 0));
$$;
create or replace function intg.active_webhooks()
returns table (id uuid, company_id uuid, scopes text[], since_seq bigint, created_by uuid)
language sql security definer set search_path = intg, pg_temp as $$
  select w.id, w.company_id, w.scopes, w.since_seq, w.created_by from intg.webhook w where w.enabled;
$$;
create or replace function intg.queue_delivery(p_company uuid, p_webhook uuid, p_seq bigint, p_payload jsonb)
returns void language sql security definer set search_path = intg, pg_temp as $$
  insert into intg.delivery (company_id, webhook_id, event_seq, payload) values (p_company, p_webhook, p_seq, p_payload)
  on conflict (webhook_id, event_seq) do nothing;
$$;
create or replace function intg.due_deliveries(p_limit int)
returns table (id bigint, company_id uuid, webhook_id uuid, payload jsonb, attempts int, url text, secret_sealed text)
language sql security definer set search_path = intg, pg_temp as $$
  select d.id, d.company_id, d.webhook_id, d.payload, d.attempts, w.url, w.secret_sealed
    from intg.delivery d join intg.webhook w on w.id = d.webhook_id
   where d.status = 'pending' and d.next_at <= now() and w.enabled order by d.id limit p_limit;
$$;
create or replace function intg.mark_delivery(p_id bigint, p_ok boolean, p_status int, p_error text)
returns void language sql security definer set search_path = intg, pg_temp as $$
  update intg.delivery set attempts = attempts + 1, last_status = p_status, last_error = p_error,
    status = case when p_ok then 'delivered' when attempts + 1 >= 10 then 'failed' else 'pending' end,
    delivered_at = case when p_ok then now() end,
    next_at = now() + least(interval '1 minute' * power(2, attempts), interval '6 hours')
   where id = p_id;
$$;
-- WhatsApp webhook: find the company by its phone number id, store an inbound message.
create or replace function intg.wa_lookup(p_phone_number_id text)
returns table (company_id uuid, verify_token text, app_secret_sealed text)
language sql security definer set search_path = intg, pg_temp as $$
  select w.company_id, w.verify_token, w.app_secret_sealed from intg.whatsapp w where w.phone_number_id = p_phone_number_id;
$$;
create or replace function intg.wa_by_verify_token(p_token text)
returns table (company_id uuid) language sql security definer set search_path = intg, pg_temp as $$
  select w.company_id from intg.whatsapp w where w.verify_token = p_token;
$$;
create or replace function intg.wa_inbound(p_company uuid, p_peer text, p_body text, p_wa_id text)
returns void language sql security definer set search_path = intg, pg_temp as $$
  insert into intg.wa_message (company_id, direction, peer, body, wa_id) values (p_company, 'in', p_peer, p_body, p_wa_id);
$$;
revoke all on function intg.next_events(int), intg.advance(bigint), intg.active_webhooks(), intg.queue_delivery(uuid, uuid, bigint, jsonb),
  intg.due_deliveries(int), intg.mark_delivery(bigint, boolean, int, text), intg.wa_lookup(text), intg.wa_by_verify_token(text),
  intg.wa_inbound(uuid, text, text, text) from public;
grant execute on function intg.next_events(int), intg.advance(bigint), intg.active_webhooks(), intg.queue_delivery(uuid, uuid, bigint, jsonb),
  intg.due_deliveries(int), intg.mark_delivery(bigint, boolean, int, text), intg.wa_lookup(text), intg.wa_by_verify_token(text),
  intg.wa_inbound(uuid, text, text, text) to erp4_app;

-- Customers get a mobile number (WhatsApp).
alter table ar.customer add column phone text check (phone ~ '^\+?[0-9 ()-]{6,20}$');
