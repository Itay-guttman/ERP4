-- Spend apps, second step: contracts with renewal dates (Zip's "proactive renewals") and supplier
-- onboarding (the checklist before a vendor is used). Plain tenant tables: no state machine.

create table proc.contract (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  name text not null,
  vendor_id uuid,
  owner_id uuid,
  start_date date,
  end_date date,
  notice_days integer not null default 60 check (notice_days >= 0 and notice_days <= 730),
  auto_renews boolean not null default false,
  annual_value numeric(20, 6) check (annual_value is null or annual_value >= 0),
  currency char(3) references ledger.currency (code),
  status text not null default 'active' check (status in ('active', 'renewing', 'ended', 'cancelled')),
  file_id uuid,
  notes text,
  check (end_date is null or start_date is null or end_date >= start_date),
  unique (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (owner_id, company_id) references hr.employee (id, company_id),
  foreign key (file_id, company_id) references spend.file (id, company_id)
);
select core.tenant_table('proc.contract');

create table proc.onboarding (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  custom jsonb not null default '{}',
  vendor_id uuid not null,
  status text not null default 'invited'
    check (status in ('invited', 'documents', 'review', 'approved', 'blocked')),
  tax_certificate boolean not null default false,
  bank_verified boolean not null default false,
  insurance boolean not null default false,
  risk text not null default 'low' check (risk in ('low', 'medium', 'high')),
  preferred boolean not null default false,
  reviewer_id uuid,
  file_id uuid,
  notes text,
  unique (id, company_id),
  unique (company_id, vendor_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (reviewer_id, company_id) references hr.employee (id, company_id),
  foreign key (file_id, company_id) references spend.file (id, company_id)
);
select core.tenant_table('proc.onboarding');

-- Only an owner approves a supplier or marks one preferred (the same rule as approval rules).
create function spend.onboarding_owner() returns trigger language plpgsql as $$
begin
  if not spend.is_system() and not spend.is_owner(new.company_id) and (
       (tg_op = 'INSERT' and (new.status = 'approved' or new.preferred))
    or (tg_op = 'UPDATE' and (new.status is distinct from old.status and new.status = 'approved'
                              or new.preferred is distinct from old.preferred))
  ) then
    raise exception 'spend: only an owner of the company approves a supplier or marks it preferred'
      using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger owner_only before insert or update on proc.onboarding
  for each row execute function spend.onboarding_owner();
