-- 0011: inventory (spec 6). Stock is an append-only movement ledger valued at moving average per
-- item and warehouse, posted to the GL at move time (perpetual). Valuation always equals GL.

create schema if not exists inv;

create table inv.settings (
  company_id uuid primary key references core.company (id),
  inventory_account_id uuid not null,
  adjustment_account_id uuid not null,
  foreign key (inventory_account_id, company_id) references ledger.account (id, company_id),
  foreign key (adjustment_account_id, company_id) references ledger.account (id, company_id)
);

create table inv.item (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  sku text not null,
  name_he text not null,
  name_en text not null,
  kind text not null check (kind in ('stock', 'service', 'kit')),
  uom text not null default 'unit',
  created_at timestamptz not null default now(),
  unique (company_id, sku),
  unique (id, company_id)
);

create table inv.warehouse (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  code text not null,
  name_he text not null,
  name_en text not null,
  unique (company_id, code),
  unique (id, company_id)
);

-- Running position per item and warehouse, updated only by inv functions under a row lock.
create table inv.position (
  company_id uuid not null,
  item_id uuid not null,
  warehouse_id uuid not null,
  qty numeric(20, 6) not null default 0 check (qty >= 0),
  value numeric(20, 6) not null default 0 check (value >= 0),
  primary key (item_id, warehouse_id),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id),
  check (qty > 0 or value = 0)
);

create table inv.move (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  item_id uuid not null,
  warehouse_id uuid not null,
  move_date date not null,
  move_type text not null check (move_type in ('receipt', 'issue', 'adjust_in', 'adjust_out', 'transfer_in', 'transfer_out', 'assembly_in', 'assembly_out', 'cost_adjust')),
  qty numeric(20, 6) not null,            -- signed: + into stock, - out of stock (0 for cost_adjust)
  value numeric(20, 6) not null,          -- signed functional value moved
  qty_after numeric(20, 6) not null,
  value_after numeric(20, 6) not null,
  source_module text not null,
  source_doc_type text not null,
  source_doc_id text not null,
  operation_key text not null,
  request_hash text not null,
  journal_entry_id uuid,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (company_id, operation_key, item_id, warehouse_id, move_type),
  foreign key (item_id, company_id) references inv.item (id, company_id),
  foreign key (warehouse_id, company_id) references inv.warehouse (id, company_id),
  foreign key (journal_entry_id, company_id) references ledger.journal_entry (id, company_id)
);
create index on inv.move (item_id, warehouse_id, created_at);

create or replace function inv.forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '%.% rows are immutable', tg_table_schema, tg_table_name;
end $$;
create trigger move_immutable before update or delete on inv.move for each row execute function inv.forbid_change();

-- The inventory account is fixed once stock has moved (valuation must keep matching that GL account).
create or replace function inv.guard_settings() returns trigger language plpgsql as $$
begin
  if (old.inventory_account_id <> new.inventory_account_id)
     and exists (select 1 from inv.move where company_id = old.company_id) then
    raise exception 'the inventory account cannot change after stock has moved';
  end if;
  return new;
end $$;
create trigger settings_guard before update on inv.settings for each row execute function inv.guard_settings();

-- An item that holds stock cannot become a service.
create or replace function inv.guard_item() returns trigger language plpgsql as $$
begin
  if old.kind <> new.kind and new.kind = 'service'
     and exists (select 1 from inv.position where item_id = old.id and qty > 0) then
    raise exception 'an item with stock cannot become a service';
  end if;
  return new;
end $$;
create trigger item_guard before update on inv.item for each row execute function inv.guard_item();

do $$
declare t text;
begin
  foreach t in array array['inv.settings', 'inv.item', 'inv.warehouse', 'inv.position', 'inv.move'] loop
    execute format('alter table %s enable row level security', t);
    execute format(
      'create policy tenant on %s to erp4_app using (company_id = any (core.current_company_ids())) with check (company_id = any (core.current_company_ids()))',
      t);
  end loop;
end $$;

grant usage on schema inv to erp4_app;
grant select, insert, update on inv.settings, inv.item, inv.warehouse, inv.position to erp4_app;
grant select, insert on inv.move to erp4_app;
