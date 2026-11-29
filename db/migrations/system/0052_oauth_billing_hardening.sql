-- 0052: OAuth and billing hardening after review round 5 (29.11.2026).
--
-- OAuth
-- B1: token rotation expires the old access token instead of revoking it, so writes queued for
--     approval survive a refresh; only the person (or reuse detection) revokes.
-- M4: OAuth tokens are for /mcp only (audience).
-- M6/M7: every token knows its grant; ending a grant ends all its tokens; rotation is atomic.
-- M1: registration limits per address, and unused registrations are cleaned up.
alter table core.api_token add column grant_id uuid references core.oauth_grant (id);
alter table core.api_token add column audience text not null default 'api' check (audience in ('api', 'mcp'));
create index on core.api_token (grant_id);
alter table core.oauth_client add column ip text;

drop function core.resolve_api_token(text);
create function core.resolve_api_token(p_hash text)
returns table (id uuid, user_id uuid, name text, company_ids uuid[], can_write boolean, commands text[], write_mode text, audience text)
language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
declare t core.api_token;
declare live uuid[];
begin
  select * into t from core.api_token x
   where x.token_hash = p_hash and x.revoked_at is null and (x.expires_at is null or x.expires_at > now());
  if not found then return; end if;
  -- A token of an ended connection never works, whatever its own expiry says.
  if t.grant_id is not null and exists (select 1 from core.oauth_grant g where g.id = t.grant_id and g.revoked_at is not null) then
    return;
  end if;
  select array_agg(distinct ur.company_id) into live
    from core.user_role ur join core.app_user u on u.id = ur.user_id
   where ur.user_id = t.user_id and u.status = 'active' and ur.company_id = any (t.company_ids);
  if live is null or cardinality(live) = 0 then return; end if;
  if t.last_used_at is null or t.last_used_at < now() - interval '1 minute' then
    update core.api_token set last_used_at = now() where core.api_token.id = t.id;
  end if;
  return query select t.id, t.user_id, t.name, live, t.can_write, t.commands, t.write_mode, t.audience;
end $$;
revoke all on function core.resolve_api_token(text) from public;
grant execute on function core.resolve_api_token(text) to erp4_app;

drop function core.oauth_register(text, text, text[]);
create function core.oauth_register(p_id text, p_name text, p_uris text[], p_ip text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    -- Registrations nobody used within a day are removed.
    delete from core.oauth_client c where c.created_at < now() - interval '1 day'
       and not exists (select 1 from core.oauth_grant g where g.client_id = c.id);
    if (select count(*) from core.oauth_client where ip = p_ip and created_at > now() - interval '1 hour') >= 20
       or (select count(*) from core.oauth_client where created_at > now() - interval '1 hour') >= 2000 then
      raise exception 'too many client registrations; try again later';
    end if;
    insert into core.oauth_client (id, name, redirect_uris, ip) values (p_id, p_name, p_uris, left(p_ip, 100));
  end $$;

drop function core.oauth_grant_create(text, uuid, uuid[], boolean, text, uuid, text);
create function core.oauth_grant_create(p_client text, p_user uuid, p_companies uuid[], p_write boolean, p_mode text, p_refresh text)
  returns uuid
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    insert into core.oauth_grant (client_id, user_id, company_ids, can_write, write_mode, refresh_hash, refresh_expires_at)
    values (p_client, p_user, p_companies, p_write, p_mode, p_refresh, now() + interval '60 days')
    returning id
  $$;

create function core.oauth_grant_set_token(p_grant uuid, p_token uuid) returns void
  language sql security definer set search_path = pg_catalog, core, public, pg_temp as $$
    update core.api_token set grant_id = p_grant, audience = 'mcp' where id = p_token;
    update core.oauth_grant set current_token_id = p_token where id = p_grant;
  $$;

-- Atomic rotation: the grant is locked, still alive, and the refresh token still current. The old
-- access token expires (it is not revoked: approvals it queued stay valid).
drop function core.oauth_grant_rotate(uuid, text, uuid, text);
create function core.oauth_grant_rotate(p_id uuid, p_old_refresh text, p_token uuid, p_refresh text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare g core.oauth_grant;
  begin
    select * into g from core.oauth_grant where id = p_id for update;
    if not found or g.revoked_at is not null or g.refresh_hash is distinct from p_old_refresh
       or g.refresh_expires_at <= now() then
      update core.api_token set revoked_at = now() where id = p_token;
      return false;
    end if;
    update core.api_token set grant_id = p_id, audience = 'mcp' where id = p_token;
    update core.oauth_grant set current_token_id = p_token, refresh_hash = p_refresh, prev_refresh_hash = p_old_refresh,
           refresh_expires_at = now() + interval '60 days' where id = p_id;
    update core.api_token set expires_at = least(coalesce(expires_at, now()), now())
     where id = g.current_token_id and id <> p_token;
    return true;
  end $$;

create or replace function core.oauth_refresh_reuse(p_refresh text, p_client text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  declare g core.oauth_grant;
  begin
    select * into g from core.oauth_grant where prev_refresh_hash = p_refresh and client_id = p_client and revoked_at is null for update;
    if not found then return false; end if;
    update core.oauth_grant set revoked_at = now() where id = g.id;
    update core.api_token set revoked_at = now() where grant_id = g.id and revoked_at is null;
    return true;
  end $$;

-- The person's connected apps, and ending one (all of its tokens end with it).
create function core.oauth_grants_list(p_user uuid)
  returns table (id uuid, client_name text, redirect_host text, company_ids uuid[], can_write boolean, write_mode text, created_at timestamptz, last_used_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, public, pg_temp as $$
    select g.id, c.name, split_part(split_part(c.redirect_uris[1], '://', 2), '/', 1), g.company_ids, g.can_write, g.write_mode, g.created_at,
           (select max(t.last_used_at) from core.api_token t where t.grant_id = g.id)
      from core.oauth_grant g join core.oauth_client c on c.id = g.client_id
     where g.user_id = p_user and g.revoked_at is null order by g.created_at desc
  $$;

create function core.oauth_grant_revoke(p_user uuid, p_id uuid) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, public, pg_temp as $$
  begin
    update core.oauth_grant set revoked_at = now() where id = p_id and user_id = p_user and revoked_at is null;
    if not found then return false; end if;
    update core.api_token set revoked_at = now() where grant_id = p_id and revoked_at is null;
    return true;
  end $$;

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'core' and p.proname like 'oauth\_%'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to erp4_app', f);
  end loop;
end $$;

-- Billing
-- M11/M12: refunds are recorded once each (by the provider's refund key), even before the
--          invoice arrives; the invoice's refunded amount is their sum.
-- M15: disputes are counted; a lost one keeps the account restricted until a person clears it.
-- M16: billing tables answer only inside the billing module (app.billing = on), not to every
--      runtime session.
create table billing.refund (
  provider text not null,
  refund_key text not null,
  provider_invoice_id text not null,
  amount numeric(20, 2) not null,
  created_at timestamptz not null default now(),
  primary key (provider, refund_key)
);
alter table billing.subscription add column dispute_count int not null default 0 check (dispute_count >= 0);
alter table billing.subscription add column dispute_lost boolean not null default false;
alter table billing.invoice add column charge_ref text;
grant select, insert, update on billing.refund to erp4_app;

do $$
declare t text;
begin
  foreach t in array array['billing.plan', 'billing.customer', 'billing.subscription', 'billing.invoice',
                           'billing.event', 'billing.usage', 'billing.alert', 'billing.refund']
  loop
    execute format('alter table %s enable row level security', t);
    execute format('create policy billing_module on %s to erp4_app using (current_setting(''app.billing'', true) = ''on'') with check (current_setting(''app.billing'', true) = ''on'')', t);
  end loop;
end $$;
