-- 0015: kits and simple assembly (spec 6). A bill of materials lists the components of a kit item;
-- an assembly document issues the components at moving average and receives the kits at the
-- rolled-up cost. Both legs post against an assembly clearing account that nets to zero per document.

alter table inv.settings add column assembly_account_id uuid;
alter table inv.settings
  add foreign key (assembly_account_id, company_id) references ledger.account (id, company_id);

create table inv.doc_series (
  company_id uuid not null references core.company (id),
  series text not null,
  next_no bigint not null default 1,
  primary key (company_id, series)
);

-- Components per one kit. Replacing a BOM deletes and re-inserts its lines (assemblies keep their own copy).
create table inv.bom_line (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  kit_item_id uuid not null,
  component_item_id uuid not null,
  qty_per numeric(20, 6) not null check (qty_per > 0),
  unique (kit_item_id, component_item_id),
  check (kit_item_id <> component_item_id),
  foreign key (kit_item_id, company_id) references inv.item (id, company_id),
  foreign key (component_item_id, company_id) references inv.item (id, company_id)
);

create table inv.assembly (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  doc_no bigint not null,
  kit_item_id uuid not null,
  warehouse_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  assembly_date date not null,
  value_func numeric(20, 6) not null check (value_func >= 0),
  operation_key text not null,
  request_hash text not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, doc_no),
  unique (company_id, operation_key),
  unique (id, company_id),
  foreign key (kit_item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id)
);

create table inv.assembly_line (
  id uuid primary key default gen_random_uuid(),
  assembly_id uuid not null,
  company_id uuid not null,
  component_item_id uuid not null,
  qty numeric(20, 6) not null check (qty > 0),
  value_func numeric(20, 6) not null check (value_func >= 0),
  unique (assembly_id, component_item_id),
  foreign key (assembly_id, company_id) references inv.assembly (id, company_id),
  foreign key (component_item_id, company_id) references inv.item (id, company_id)
);

create trigger assembly_immutable before update or delete on inv.assembly for each row execute function inv.forbid_change();
create trigger assembly_line_immutable before update or delete on inv.assembly_line for each row execute function inv.forbid_change();

do $$
declare t text;
begin
  foreach t in array array['inv.doc_series', 'inv.bom_line', 'inv.assembly', 'inv.assembly_line'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant select, insert, update on inv.doc_series to erp4_app;
grant select, insert, delete on inv.bom_line to erp4_app;
grant select, insert on inv.assembly, inv.assembly_line to erp4_app;
