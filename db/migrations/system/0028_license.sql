-- 0028: the installation's ERP4 Custom license key (one row). Verified offline against the
-- ERP4 public key; it only gates whether Custom features may write (ADR-0010).
create table core.install_license (
  id int primary key default 1 check (id = 1),
  license_key text not null check (length(license_key) <= 8000),
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
grant select, insert, update on core.install_license to erp4_studio;
