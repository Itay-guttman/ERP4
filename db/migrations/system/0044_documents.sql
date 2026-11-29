-- 0044: document production (29.11.2026). Each company's document look: logo, accent colour,
-- address and contact details (an Israeli tax invoice shows the issuer's address), footer and bank
-- details for payment. Customers and vendors get an address and e-mail for the documents.
create table core.company_profile (
  company_id uuid primary key references core.company (id),
  address text check (length(address) <= 300),
  phone text check (length(phone) <= 40),
  email text check (length(email) <= 200),
  website text check (length(website) <= 200),
  -- A data URL of the logo (PNG, JPEG, WebP or SVG), at most about 500 KB.
  logo text check (
    logo is null or (length(logo) <= 700000
      and logo ~ '^data:image/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$')
  ),
  accent text not null default '#0f766e' check (accent ~ '^#[0-9a-fA-F]{6}$'),
  footer text check (length(footer) <= 500),
  bank_details text check (length(bank_details) <= 300),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table core.company_profile enable row level security;
create policy tenant on core.company_profile to erp4_app
  using (company_id = any (core.current_company_ids()))
  with check (company_id = any (core.current_company_ids()));
grant select, insert, update on core.company_profile to erp4_app;

alter table ar.customer add column address text check (length(address) <= 300);
alter table ar.customer add column email text check (length(email) <= 200);
alter table ap.vendor add column address text check (length(address) <= 300);
alter table ap.vendor add column phone text check (length(phone) <= 40);
alter table ap.vendor add column email text check (length(email) <= 200);
