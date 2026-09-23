-- The two Phase 1 capabilities the catalog could name but not build.
--
-- The Coach can already diagnose "contract levels and CE tracked by memory"
-- and "no view of where I stand". REMEDIES promises a build for each. Until
-- this migration there was no table behind either promise, so a diagnosis of
-- either one led to a build request the Builder had no action to satisfy.
--
-- Both tables sit in the core rather than in modules/life, deliberately. A
-- downline roster and a dashboard are not life-insurance concepts; contract
-- level and chargeback exposure are, and those are columns. A second vertical
-- reuses the tables and fills the same columns with its own vocabulary.

-- ------------------------------------------------------------- the downline
--
-- Who is on the team, and the four things a team leader actually has to know
-- about each of them. Every one of these is something that costs money when it
-- is wrong: an unlicensed agent cannot write, an expired CE quietly stops
-- someone producing, a contract level decides the override, and chargeback
-- exposure is the number nobody tracks until it is taken back.
create table team_members (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  name          text not null,
  email         text,
  phone         text,

  -- Contract level as the IMO writes it: "85", "Exec Vice Chairman", "SMD".
  -- Free text on purpose — every IMO names these differently, and normalising
  -- them into our own scale would be inventing a fact about someone's pay.
  contract_level text,
  -- The override the team leader earns on this person's production, in points.
  -- Null means "not worked out", which is different from zero.
  override_points numeric,

  -- Two-letter states. Resident licence first by convention, not enforced.
  states_licensed text[] not null default '{}',
  ce_due_on     date,
  ce_status     text not null default 'unknown'
                  check (ce_status in ('current', 'due_soon', 'overdue', 'unknown')),

  -- What would be taken back if this person's business lapsed inside the
  -- chargeback window. The team leader carries part of this, which is the
  -- whole reason it belongs on the roster rather than in someone's head.
  chargeback_exposure_usd numeric not null default 0,

  recruited_on  date,
  status        text not null default 'active'
                  check (status in ('active', 'inactive', 'onboarding')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index on team_members (org_id);
-- The roster is read sorted by who needs attention first, and CE is the
-- soonest-expiring thing on it.
create index on team_members (org_id, ce_due_on) where ce_due_on is not null;

comment on table team_members is
  'The downline. One row per agent under this org, with the four facts a team leader is paid to keep track of.';
comment on column team_members.contract_level is
  'As the IMO writes it. Never normalised into a scale of ours — that would be inventing a fact about someone''s pay.';
comment on column team_members.chargeback_exposure_usd is
  'Advanced commission still inside the chargeback window. Part of this lands on the team leader.';

-- --------------------------------------------------------------- dashboards
--
-- A dashboard is a saved question, not a page. It names which signals to
-- compute and which source the numbers come from; packages/shared/insight.ts
-- does the arithmetic and the model only writes the sentence over the top.
create table dashboards (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  name       text not null,

  -- 'manual' means the agent enters their own numbers, which is the honest
  -- default: WFG has no API, and the extraction layer is Stage 2. A dashboard
  -- that works on day one beats one that waits for a scraper.
  source     text not null default 'manual'
               check (source in ('manual', 'wfg')),

  -- Which signals this dashboard shows, by key. Read by computeSignals.
  metrics    text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (org_id, name)
);
create index on dashboards (org_id);

comment on table dashboards is
  'A saved set of signals. The numbers are computed in code from snapshots and targets; the model only narrates them.';

-- ---------------------------------------------------------------------- RLS
--
-- Same shape as every other tenant table. force row level security matters
-- because the owner of these tables would otherwise be exempt from its own
-- policy.
do $$
declare t text;
begin
  foreach t in array array['team_members', 'dashboards']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$
      create policy org_access on %I
      for all
      using (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
      with check (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
    $p$, t);
  end loop;
end $$;

-- ------------------------------------------------------------- CE, computed
--
-- ce_status is stored so a roster read is one query, but storing it means it
-- goes stale the moment a date passes. This keeps it true on write, and a
-- nightly sweep can re-run it by touching updated_at.
create or replace function public.team_ce_status(p_due date)
returns text
language sql
-- stable, not immutable: it reads current_date, so the same input gives a
-- different answer tomorrow. Marking it immutable would let a plan cache
-- yesterday's answer.
stable
set search_path = ''
as $$
  select case
    when p_due is null then 'unknown'
    when p_due < current_date then 'overdue'
    when p_due < current_date + interval '60 days' then 'due_soon'
    else 'current'
  end;
$$;

comment on function public.team_ce_status is
  'CE status from a due date. Sixty days is the window where it is still fixable without losing writing time.';

create or replace function public.team_members_set_ce()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.ce_status := public.team_ce_status(new.ce_due_on);
  new.updated_at := now();
  return new;
end;
$$;

create trigger team_members_ce
  before insert or update on team_members
  for each row execute function public.team_members_set_ce();
