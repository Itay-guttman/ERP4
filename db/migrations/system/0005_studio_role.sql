-- 0005: erp4_studio, the limited role that applies approved changesets (ADR-0006).
-- It may create tables in schema ext and write metadata, nothing else. The server holds
-- this login instead of the owner, so a compromised server cannot alter core schemas.
do $$
begin
  if not exists (select from pg_roles where rolname = 'erp4_studio') then
    create role erp4_studio nologin;
  end if;
end $$;

grant usage on schema core, meta, audit to erp4_studio;
grant usage, create on schema ext to erp4_studio;
grant select on core.company, core.app_user, core.role, core.user_role to erp4_studio;
grant references on core.company, core.app_user to erp4_studio;
grant select, insert, update on meta.state, meta.entity, meta.field, meta.relation, meta.form, meta.changeset
  to erp4_studio;
grant select, insert on audit.command_log to erp4_studio;
grant select, update on audit.chain_head to erp4_studio;
-- Studio sessions bypass company RLS on metadata-level reads only through these policies.
create policy user_role_studio on core.user_role for select to erp4_studio using (true);
create policy company_studio on core.company for select to erp4_studio using (true);
create policy command_log_studio_write on audit.command_log for insert to erp4_studio
  with check (principal_id = core.current_principal_id() and company_id is null);
