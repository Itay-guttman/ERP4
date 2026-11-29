-- 0072: revoking an app's API access matches sign-in addresses the same way access is granted
-- (by URL origin, normalised in the server), not by their raw text: a client registered with
-- https://WMS.example.com/cb or https://wms.example.com:443/cb is the same origin and is revoked
-- too (review of 0071). The server lists the company's API grants with their addresses, picks the
-- ones from the app's origin, and revokes exactly those.
drop function core.oauth_revoke_app(uuid, text);

create function core.oauth_api_grants(p_company uuid)
  returns table (id uuid, redirect_uris text[])
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select g.id, c.redirect_uris
      from core.oauth_grant g join core.oauth_client c on c.id = g.client_id
     where g.audience = 'api' and g.revoked_at is null and p_company = any (g.company_ids)
       and p_company = any (core.current_company_ids())
  $$;

create function core.oauth_revoke_grants(p_company uuid, p_ids uuid[]) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare n integer;
  begin
    if not p_company = any (core.current_company_ids()) then return 0; end if;
    with g as (
      update core.oauth_grant g set revoked_at = now()
       where g.id = any (p_ids) and g.audience = 'api' and g.revoked_at is null
         and p_company = any (g.company_ids)
      returning g.current_token_id
    )
    update core.api_token t set revoked_at = now()
      from g where t.id = g.current_token_id and t.revoked_at is null;
    get diagnostics n = row_count;
    return n;
  end $$;

revoke all on function core.oauth_api_grants(uuid) from public;
grant execute on function core.oauth_api_grants(uuid) to erp4_app;
revoke all on function core.oauth_revoke_grants(uuid, uuid[]) from public;
grant execute on function core.oauth_revoke_grants(uuid, uuid[]) to erp4_app;
