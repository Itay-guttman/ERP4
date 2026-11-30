-- 0079: the person's language follows the app. The app keeps the screen language in the browser;
-- it now also saves it here, so what the server writes to the person (e-mails, the app-connection
-- approval page, notices) is in the language they work in.
create function core.user_set_locale(p_user uuid, p_locale text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    if p_user is distinct from core.current_principal_id() then
      raise exception 'locale: only for yourself';
    end if;
    if p_locale is null or p_locale not in ('he', 'en') then raise exception 'locale: he or en'; end if;
    update core.app_user set locale = p_locale where id = p_user and locale is distinct from p_locale;
  end $$;

revoke all on function core.user_set_locale(uuid, text) from public;
grant execute on function core.user_set_locale(uuid, text) to erp4_app;
