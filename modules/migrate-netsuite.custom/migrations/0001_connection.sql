-- migrate-netsuite 0001: the NetSuite connection per company (OAuth 2.0 client credentials,
-- machine to machine). The certificate's private key is sealed by the application
-- (AES-256-GCM, ERP4_SECRET_KEY); only people set it.
create schema if not exists ns;
grant usage on schema ns to erp4_app;
create table ns.connection (
  company_id uuid primary key references core.company (id),
  account_id text not null check (account_id ~ '^[A-Za-z0-9_-]{1,40}$'),
  client_id text not null check (length(client_id) between 1 and 200),
  certificate_id text not null check (length(certificate_id) between 1 and 200),
  algorithm text not null default 'PS256' check (algorithm in ('PS256', 'ES256')),
  private_key_sealed text not null,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table ns.connection enable row level security;
create policy tenant on ns.connection to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()));
grant select, insert, update on ns.connection to erp4_app;
