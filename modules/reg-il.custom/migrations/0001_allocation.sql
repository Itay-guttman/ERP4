-- reg-il 0001: allocation numbers from the ITA (Israel Invoices). Settings and OAuth tokens per
-- company (secrets sealed by the application), one allocation row per invoice with its state.
create schema if not exists regil;
grant usage on schema regil to erp4_app;

create table regil.settings (
  company_id uuid primary key references core.company (id),
  vat_number text not null check (vat_number ~ '^\d{9}$'),
  -- Registration-certificate number; until registered, the issuer's company number (§3.1 #15).
  software_number text not null check (software_number ~ '^\d{1,9}$'),
  environment text not null default 'sandbox' check (environment in ('sandbox', 'production')),
  client_id text,
  client_secret_sealed text,
  redirect_uri text,
  enabled boolean not null default false,
  enabled_on date,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);

create table regil.oauth_token (
  company_id uuid primary key references core.company (id),
  access_sealed text not null,
  access_expires_at timestamptz not null,
  refresh_sealed text not null,
  refresh_expires_at timestamptz not null,
  consented_by uuid not null,
  updated_at timestamptz not null default now()
);

create table regil.oauth_state (
  state text primary key,
  company_id uuid not null references core.company (id),
  user_id uuid not null,
  created_at timestamptz not null default now()
);

create table regil.allocation (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  invoice_id uuid not null unique,
  -- Sent as invoice_id to the ITA; stable for the document's life (§11).
  ita_invoice_id text not null unique,
  status text not null check (status in ('not_required', 'sending', 'approved', 'refused', 'decided', 'invalid', 'error')),
  decision text check (decision in ('cancel', 'continue', 'hearing')),
  request jsonb,
  response jsonb,
  confirmation_number text,
  printed_number text,
  error_code int,
  error text,
  attempts int not null default 0,
  forced boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (invoice_id, company_id) references ar.invoice (id, company_id)
);
create index on regil.allocation (company_id, status);

do $$
declare t text;
begin
  foreach t in array array['regil.settings', 'regil.oauth_token', 'regil.oauth_state', 'regil.allocation'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;
grant select, insert, update on regil.settings, regil.oauth_token, regil.allocation to erp4_app;
grant select, insert, delete on regil.oauth_state to erp4_app;

-- The background sender has no user session: invoices of enabled companies, issued on or after
-- enabling, that have not been evaluated yet.
create or replace function regil.pending_invoices()
returns table (company_id uuid, invoice_id uuid, created_by uuid)
language sql security definer set search_path = regil, ar, pg_temp as $$
  select i.company_id, i.id, i.created_by
    from ar.invoice i join regil.settings s on s.company_id = i.company_id
   where s.enabled and i.issue_date >= s.enabled_on and i.doc_type = 'tax_invoice'
     and i.allocation_status = 'not_required'
     and not exists (select 1 from regil.allocation a where a.invoice_id = i.id)
   order by i.created_at
   limit 50;
$$;
revoke all on function regil.pending_invoices() from public;
grant execute on function regil.pending_invoices() to erp4_app;

-- The OAuth callback arrives from the ITA without a user session: consume the one-time state
-- (valid 15 minutes) and return whose consent it is.
create or replace function regil.consume_oauth_state(p_state text)
returns table (company_id uuid, user_id uuid)
language sql security definer set search_path = regil, pg_temp as $$
  delete from regil.oauth_state s where s.state = p_state and s.created_at > now() - interval '15 minutes'
  returning s.company_id, s.user_id;
$$;
revoke all on function regil.consume_oauth_state(text) from public;
grant execute on function regil.consume_oauth_state(text) to erp4_app;
