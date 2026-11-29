-- 0016: API tokens for agents and scripts (spec 7: headless first). A token acts on behalf of the
-- user who created it, for a subset of that user's companies, read-only unless it has write scope,
-- and optionally limited to named commands. Only a SHA-256 hash of the token is stored.

create table core.api_token (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references core.app_user (id),
  name text not null check (length(name) between 1 and 100),
  company_ids uuid[] not null check (cardinality(company_ids) > 0),
  token_hash text not null unique,
  token_prefix text not null,
  can_write boolean not null default false,
  commands text[],
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index on core.api_token (user_id);

alter table core.api_token enable row level security;
-- A user sees the tokens they created; company scope applies on top.
create policy owner_tokens on core.api_token to erp4_app
  using (user_id = core.current_principal_id() and company_ids <@ core.current_company_ids())
  with check (user_id = core.current_principal_id() and company_ids <@ core.current_company_ids());
grant select, insert on core.api_token to erp4_app;
grant update (revoked_at) on core.api_token to erp4_app;

-- Pre-authentication lookup: the server has no session yet, so this runs as the owner and returns
-- only what is needed to build the caller's identity. Unknown, revoked or expired tokens return nothing.
create or replace function core.resolve_api_token(p_hash text)
returns table (id uuid, user_id uuid, name text, company_ids uuid[], can_write boolean, commands text[])
language sql security definer set search_path = core, pg_temp as $$
  update core.api_token t set last_used_at = now()
   where t.token_hash = p_hash and t.revoked_at is null and (t.expires_at is null or t.expires_at > now())
  returning t.id, t.user_id, t.name, t.company_ids, t.can_write, t.commands;
$$;
revoke all on function core.resolve_api_token(text) from public;
grant execute on function core.resolve_api_token(text) to erp4_app;
