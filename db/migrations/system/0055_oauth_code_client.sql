-- 0055: a code is used only by the client and redirect it was issued to (29.11.2026). Before, a
-- wrong client id still burned the code (denial of service for the real client).
drop function core.oauth_code_take(text);
create function core.oauth_code_take(p_hash text, p_client text, p_redirect text)
  returns table (client_id text, user_id uuid, redirect_uri text, code_challenge text, company_ids uuid[], can_write boolean, write_mode text, resource text)
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    delete from core.oauth_code
     where code_hash = p_hash and client_id = p_client and redirect_uri = p_redirect and expires_at > now()
    returning client_id, user_id, redirect_uri, code_challenge, company_ids, can_write, write_mode, resource
  $$;
-- Like every core.oauth_* function: only the app role runs it.
revoke all on function core.oauth_code_take(text, text, text) from public;
grant execute on function core.oauth_code_take(text, text, text) to erp4_app;
