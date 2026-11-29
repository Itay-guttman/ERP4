-- 0071: removing an app (or moving it to another address) ends its API access in that company:
-- every 'api' grant whose client signs in from the app's origin, and its current token, is
-- revoked. People approve it again after a reinstall.
create function core.oauth_revoke_app(p_company uuid, p_origin text) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare n integer;
  begin
    if not p_company = any (core.current_company_ids()) then return 0; end if;
    with g as (
      update core.oauth_grant g set revoked_at = now()
       where g.audience = 'api' and g.revoked_at is null and p_company = any (g.company_ids)
         and exists (
           select 1 from core.oauth_client c, unnest(c.redirect_uris) u
            where c.id = g.client_id
              and (u = p_origin or left(u, length(p_origin) + 1) = p_origin || '/'))
      returning g.current_token_id
    )
    update core.api_token t set revoked_at = now()
      from g where t.id = g.current_token_id and t.revoked_at is null;
    get diagnostics n = row_count;
    return n;
  end $$;
revoke all on function core.oauth_revoke_app(uuid, text) from public;
grant execute on function core.oauth_revoke_app(uuid, text) to erp4_app;
