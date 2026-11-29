-- 0019: manufacturing work orders (built through inventory assembly at rolled-up cost) and
-- import files (shipments that collect freight, customs and insurance, then apply landed cost).
create schema if not exists mfg;
create schema if not exists imp;
grant usage on schema mfg, imp to erp4_app;

create table mfg.work_center (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  name text not null,
  code text,
  capacity_hours numeric(20, 6),
  unique (id, company_id)
);

create table mfg.work_order (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  item_id uuid not null,
  warehouse_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  due_date date,
  work_center_id uuid,
  status text not null default 'planned' check (status in ('planned', 'released', 'done', 'cancelled')),
  notes text,
  assembly_id uuid,
  unique (id, company_id),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id),
  foreign key (work_center_id, company_id) references mfg.work_center (id, company_id),
  foreign key (assembly_id, company_id) references inv.assembly (id, company_id)
);

-- A finished work order is history: its quantity, item and status stay as built.
create or replace function mfg.guard_work_order() returns trigger language plpgsql as $$
begin
  if old.status = 'done' and (to_jsonb(new) - 'notes') is distinct from (to_jsonb(old) - 'notes') then
    raise exception 'a finished work order cannot change';
  end if;
  if new.status = 'done' and new.assembly_id is null then
    raise exception 'complete a work order with the complete action';
  end if;
  return new;
end $$;
create trigger work_order_guard before update on mfg.work_order for each row execute function mfg.guard_work_order();

create table imp.import_file (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  file_no text not null,
  vendor_id uuid,
  po_id uuid,
  container_no text,
  bill_of_lading text,
  incoterm text not null default 'FOB' check (incoterm in ('EXW', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP')),
  origin_country text,
  eta date,
  status text not null default 'open' check (status in ('open', 'shipped', 'at_port', 'customs', 'cleared', 'received', 'closed')),
  notes text,
  landed_cost_id uuid,
  unique (company_id, file_no),
  unique (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id),
  foreign key (po_id, company_id) references purch.po (id, company_id),
  foreign key (landed_cost_id, company_id) references purch.landed_cost (id, company_id)
);

create table imp.cost (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  import_file_id uuid not null,
  kind text not null default 'freight' check (kind in ('freight', 'customs', 'insurance', 'port', 'broker', 'other')),
  amount numeric(20, 6) not null check (amount > 0),
  vendor_id uuid,
  note text,
  unique (id, company_id),
  foreign key (import_file_id, company_id) references imp.import_file (id, company_id),
  foreign key (vendor_id, company_id) references ap.vendor (id, company_id)
);

-- Costs of a file whose landed cost was applied are history.
create or replace function imp.guard_cost() returns trigger language plpgsql as $$
begin
  if exists (select 1 from imp.import_file f where f.id = coalesce(new.import_file_id, old.import_file_id) and f.landed_cost_id is not null) then
    raise exception 'landed cost was already applied for this import file';
  end if;
  return coalesce(new, old);
end $$;
create trigger cost_guard before insert or update on imp.cost for each row execute function imp.guard_cost();

select core.tenant_table(t) from unnest(array['mfg.work_center', 'mfg.work_order', 'imp.import_file', 'imp.cost']::regclass[]) as t;
