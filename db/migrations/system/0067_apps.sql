-- 0067: ERP4 apps. An app is a separate, self-hosted service (a WMS, a field-service app) that
-- works with ERP4 only through the public API, signed in with OAuth. Installing it in a company
-- records its manifest (erp4-app.json), adds its menu entries and creates the columns it needs;
-- uninstalling archives those columns (their values stay) and hides the menu.
create table ui.app_install (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.company (id),
  key text not null check (key ~ '^[a-z][a-z0-9-]{1,40}$'),
  manifest jsonb not null,
  -- The columns this install created: [{entity, key, label}], so uninstall and reinstall find them.
  fields jsonb not null default '[]',
  installed_by uuid not null,
  installed_at timestamptz not null default now(),
  removed_at timestamptz,
  unique (company_id, key)
);
select core.tenant_table('ui.app_install');
