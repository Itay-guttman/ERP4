-- 0068: the demo company. Every new installation gets, next to the real company, a demo company
-- with sample data to try ERP4 on and to show customers: American names in English, Israeli
-- names in Hebrew. Posted books cannot be deleted, so sample data never goes into a real company.
alter table core.company
  add column demo text check (demo in ('he', 'en')),
  add column demo_loaded_at timestamptz;

-- Claims the demo company's first load (once): the caller must be in the company.
create function core.demo_claim(p_company uuid) returns text
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.company set demo_loaded_at = now()
     where id = p_company and demo is not null and demo_loaded_at is null
       and p_company = any (core.current_company_ids())
    returning demo
  $$;

-- A load that failed half-way is offered again (its commands replay by idempotency key).
create function core.demo_release(p_company uuid) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.company set demo_loaded_at = null
     where id = p_company and demo is not null and p_company = any (core.current_company_ids())
  $$;
