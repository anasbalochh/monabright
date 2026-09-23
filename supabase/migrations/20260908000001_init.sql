-- Monabright — initial schema.
--
-- Two rules hold for every table below:
--   1. every tenant-owned table has org_id, and RLS is ON
--   2. every org_id is indexed  (missing indexes on policy columns are the
--      single biggest cause of slow queries under RLS)
--
-- Policies never run a per-row subquery. Allowed orgs come from the JWT,
-- resolved once per statement as an InitPlan. NB: `= any (select f())` is the
-- SQL subquery form and fails with "uuid = uuid[]"; wrapping the scalar
-- subquery in coalesce() keeps it an array, index-usable, evaluated once.

create extension if not exists "pgcrypto";

create schema if not exists app;

-- ---------------------------------------------------------------- tenancy

-- Which orgs the current caller may touch.
--
-- Web requests  -> org ids from the JWT app_metadata claim.
-- Worker jobs   -> a single org set by withOrg() via set_config().
--
-- STABLE so Postgres evaluates it once per statement, not once per row.
create or replace function app.allowed_orgs()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when coalesce(current_setting('app.current_org', true), '') <> '' then
      array[current_setting('app.current_org', true)::uuid]
    else
      coalesce(
        (
          select array_agg(value::uuid)
          from jsonb_array_elements_text(
            coalesce(
              nullif(current_setting('request.jwt.claims', true), '')::jsonb
                -> 'app_metadata' -> 'org_ids',
              '[]'::jsonb
            )
          )
        ),
        '{}'::uuid[]
      )
  end
$$;

comment on function app.allowed_orgs is
  'Org ids the current caller may access. Read by every RLS policy.';

-- Worker entry point. Called by withOrg() before any job work runs, so the
-- connection is pinned to exactly one org for the duration.
create or replace function public.set_current_org(org uuid)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  select set_config('app.current_org', org::text, true);
$$;

revoke execute on function public.set_current_org(uuid) from public, anon, authenticated;

create type app.brand_tier as enum ('unregistered', 'sole_proprietor', 'standard');
create type app.campaign_status as enum ('none', 'pending', 'approved', 'rejected');
create type app.member_role as enum ('owner', 'admin', 'member', 'viewer');

create table orgs (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  -- Collected verbatim from the owner. Carriers reject anything that does not
  -- match IRS records exactly, so these are never model-generated or tidied.
  legal_name      text,
  entity_type     text,
  ein             text,
  brand_tier      app.brand_tier not null default 'unregistered',
  campaign_status app.campaign_status not null default 'none',
  plan            text not null default 'trial',
  created_at      timestamptz not null default now()
);

create table memberships (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  user_id    uuid not null,
  role       app.member_role not null default 'member',
  created_at timestamptz not null default now(),
  unique (org_id, user_id)
);
create index on memberships (org_id);
create index on memberships (user_id);

-- ---------------------------------------------------------------- crm core

create table contacts (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs(id) on delete cascade,
  first_name   text,
  last_name    text,
  email        text,
  phone        text,
  timezone     text not null default 'America/New_York',
  source       text,
  custom       jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);
create index on contacts (org_id);
create index on contacts (org_id, created_at desc);
create unique index contacts_org_phone_key on contacts (org_id, phone) where phone is not null;

create table custom_fields (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  key        text not null,
  label      text not null,
  kind       text not null check (kind in ('text', 'number', 'date', 'select', 'boolean')),
  options    jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (org_id, key)
);
create index on custom_fields (org_id);

create table pipelines (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  name       text not null,
  created_at timestamptz not null default now()
);
create index on pipelines (org_id);

create table stages (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  pipeline_id uuid not null references pipelines(id) on delete cascade,
  name        text not null,
  position    int not null
);
create index on stages (org_id);
create index on stages (pipeline_id, position);

create table opportunities (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  contact_id  uuid not null references contacts(id) on delete cascade,
  pipeline_id uuid not null references pipelines(id) on delete cascade,
  stage_id    uuid not null references stages(id),
  value_cents bigint,
  created_at  timestamptz not null default now()
);
create index on opportunities (org_id);
create index on opportunities (org_id, stage_id);

create table activities (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  kind       text not null,
  body       text,
  meta       jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index on activities (org_id);
create index on activities (contact_id, created_at desc);

-- ---------------------------------------------------------------- follow-up

create table sequences (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  name       text not null,
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
create index on sequences (org_id);

create table sequence_steps (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  sequence_id uuid not null references sequences(id) on delete cascade,
  position    int not null,
  wait_hours  int not null default 24 check (wait_hours >= 0),
  channel     text not null check (channel in ('sms', 'email')),
  subject     text,
  body        text not null,
  unique (sequence_id, position)
);
create index on sequence_steps (org_id);

create table enrollments (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  sequence_id uuid not null references sequences(id) on delete cascade,
  contact_id  uuid not null references contacts(id) on delete cascade,
  step_index  int not null default 0,
  next_run_at timestamptz not null default now(),
  status      text not null default 'active'
                check (status in ('active', 'done', 'stopped', 'failed')),
  created_at  timestamptz not null default now(),
  unique (sequence_id, contact_id)
);
create index on enrollments (org_id);
-- The worker's only hot query: claim due rows. Partial index keeps it small.
create index enrollments_due_idx on enrollments (next_run_at)
  where status = 'active';

-- ---------------------------------------------------------------- consent

-- Append-only. Never updated, never deleted. A boolean column cannot
-- reconstruct an audit trail and carriers ask for one.
create table consents (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  contact_id  uuid not null references contacts(id) on delete cascade,
  channel     text not null check (channel in ('sms', 'email')),
  kind        text not null check (kind in ('marketing', 'transactional')),
  granted     boolean not null,
  source      text not null,
  ip          inet,
  user_agent  text,
  text_shown  text not null,
  created_at  timestamptz not null default now()
);
create index on consents (org_id);
create index on consents (contact_id, channel, kind, created_at desc);

create table forms (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  slug       text not null,
  name       text not null,
  fields     jsonb not null default '[]'::jsonb,
  consent_text text not null,
  created_at timestamptz not null default now(),
  unique (org_id, slug)
);
create index on forms (org_id);

create table messages (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  contact_id     uuid not null references contacts(id) on delete cascade,
  channel        text not null check (channel in ('sms', 'email')),
  direction      text not null check (direction in ('out', 'in')),
  body           text not null,
  status         text not null,
  refused_reason text,
  -- Set before dispatch. The unique index below is what stops a redeploy
  -- mid-sequence from sending the same message twice.
  idempotency_key text,
  provider_id    text,
  created_at     timestamptz not null default now()
);
create index on messages (org_id);
create index on messages (contact_id, created_at desc);
create unique index messages_idempotency_key_uidx
  on messages (org_id, idempotency_key) where idempotency_key is not null;

-- ---------------------------------------------------------------- agents

create table agent_runs (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs(id) on delete cascade,
  agent        text not null,
  channel      text not null default 'text' check (channel in ('text', 'voice')),
  model        text not null,
  messages     jsonb not null default '[]'::jsonb,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cached_tokens int not null default 0,
  cost_usd     numeric(10,6) not null default 0,
  latency_ms   int,
  status       text not null default 'running'
                 check (status in ('running', 'ok', 'error')),
  error        text,
  created_at   timestamptz not null default now()
);
create index on agent_runs (org_id, created_at desc);

create table diagnoses (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  agent_run_id   uuid references agent_runs(id) on delete set null,
  version        text not null default '1',
  data           jsonb not null,
  approved_at    timestamptz,
  created_at     timestamptz not null default now()
);
create index on diagnoses (org_id, created_at desc);

create table build_plans (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs(id) on delete cascade,
  diagnosis_id uuid not null references diagnoses(id) on delete cascade,
  actions      jsonb not null,
  status       text not null default 'proposed'
                 check (status in ('proposed', 'approved', 'applied', 'failed', 'rolled_back')),
  created_at   timestamptz not null default now()
);
create index on build_plans (org_id, created_at desc);

create table build_effects (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  build_plan_id uuid not null references build_plans(id) on delete cascade,
  action_id     text not null,
  entity        text not null,
  entity_id     uuid not null,
  created_at    timestamptz not null default now()
);
create index on build_effects (org_id);
create index on build_effects (build_plan_id);

-- ------------------------------------------------------- life module seam

create table data_sources (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  kind       text not null,
  -- Session material only, encrypted before it ever reaches this column.
  -- Never a password. Never logged, never returned to the client.
  secret_enc bytea,
  status     text not null default 'disconnected',
  last_run_at timestamptz,
  created_at timestamptz not null default now(),
  unique (org_id, kind)
);
create index on data_sources (org_id);

-- Immutable. History cannot be backfilled, so we write from day one.
create table snapshots (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  source     text not null,
  metrics    jsonb not null,
  flagged    boolean not null default false,
  taken_at   timestamptz not null default now()
);
create index on snapshots (org_id, taken_at desc);

create table targets (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  key        text not null,
  label      text not null,
  target     numeric not null,
  deadline   date,
  origin     text not null default 'agent' check (origin in ('agent', 'imo')),
  unique (org_id, key)
);
create index on targets (org_id);

-- ---------------------------------------------------------------- RLS

do $$
declare t text;
begin
  foreach t in array array[
    'orgs','memberships','contacts','custom_fields','pipelines','stages',
    'opportunities','activities','sequences','sequence_steps','enrollments',
    'consents','forms','messages','agent_runs','diagnoses','build_plans',
    'build_effects','data_sources','snapshots','targets'
  ]
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);

    if t = 'orgs' then
      execute format($p$
        create policy org_access on %I
        for all
        using (id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
        with check (id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
      $p$, t);
    else
      execute format($p$
        create policy org_access on %I
        for all
        using (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
        with check (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
      $p$, t);
    end if;
  end loop;
end $$;

-- Consent is an audit trail. Nothing may rewrite history.
create policy consents_append_only on consents as restrictive
  for update using (false);
create policy consents_no_delete on consents as restrictive
  for delete using (false);

create policy snapshots_immutable on snapshots as restrictive
  for update using (false);
