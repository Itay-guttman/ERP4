-- 0050: platform billing (29.11.2026). How ERP4 itself sells subscriptions: Paddle or Polar
-- (merchant of record) today, Stripe later. Installation-level tables, not company data: only the
-- billing routes (installation admins, ERP4_PLATFORM_BILLING=1) and signed webhooks touch them.
create schema if not exists billing;
grant usage on schema billing to erp4_app;

create table billing.plan (
  id text primary key check (id ~ '^[a-z][a-z0-9_-]{1,40}$'),
  name text not null check (length(name) between 1 and 80),
  interval text not null check (interval in ('month', 'year')),
  currency char(3) not null,
  -- {model: flat|per_seat|tiered|volume, base, unit, included_seats, tiers:[{up_to, unit, flat}],
  --  usage: [{meter, included, unit}]}  (amounts as decimal strings)
  pricing jsonb not null,
  -- The provider's price ids: {paddle: "pri_…", polar: "<product uuid>", stripe: "price_…"}.
  provider_prices jsonb not null default '{}',
  features text[] not null default '{}',
  limits jsonb not null default '{}',
  trial_days int not null default 0 check (trial_days between 0 and 90),
  rank int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table billing.customer (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('paddle', 'polar', 'stripe')),
  provider_customer_id text not null,
  name text,
  email text,
  country char(2),
  created_at timestamptz not null default now(),
  unique (provider, provider_customer_id)
);

create table billing.subscription (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references billing.customer (id),
  provider text not null,
  provider_sub_id text not null,
  provider_item_id text,
  plan_id text references billing.plan (id),
  provider_price text,
  status text not null check (status in ('trialing', 'active', 'past_due', 'paused', 'canceled', 'incomplete', 'unpaid')),
  seats int not null default 1 check (seats >= 0),
  current_period_start timestamptz,
  current_period_end timestamptz,
  trial_end timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  ended_at timestamptz,
  past_due_since timestamptz,
  grace_until timestamptz,
  dispute_open boolean not null default false,
  scheduled_plan_id text references billing.plan (id),
  scheduled_seats int,
  scheduled_at timestamptz,
  last_event_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (provider, provider_sub_id)
);

create table billing.invoice (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid references billing.subscription (id),
  provider text not null,
  provider_invoice_id text not null,
  status text not null check (status in ('paid', 'open', 'failed', 'refunded', 'partially_refunded', 'void')),
  amount numeric(20, 2) not null default 0,
  tax numeric(20, 2) not null default 0,
  refunded numeric(20, 2) not null default 0,
  currency char(3),
  attempt_count int not null default 0,
  next_retry_at timestamptz,
  paid_at timestamptz,
  billing_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, provider_invoice_id)
);

create table billing.event (
  id bigserial primary key,
  provider text not null,
  provider_event_id text not null,
  type text not null,
  occurred_at timestamptz,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  error text,
  unique (provider, provider_event_id)
);

create table billing.usage (
  id bigserial primary key,
  subscription_id uuid not null references billing.subscription (id),
  meter text not null check (meter ~ '^[a-z][a-z0-9_]{0,40}$'),
  quantity numeric(20, 4) not null check (quantity >= 0),
  occurred_at timestamptz not null default now(),
  reported_at timestamptz
);

-- What needs a person: failed payments, disputes, ending trials, schedule failures.
create table billing.alert (
  id bigserial primary key,
  subscription_id uuid references billing.subscription (id),
  kind text not null,
  text text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

grant select, insert, update on billing.plan, billing.customer, billing.subscription, billing.invoice,
  billing.event, billing.usage, billing.alert to erp4_app;
grant usage on all sequences in schema billing to erp4_app;
