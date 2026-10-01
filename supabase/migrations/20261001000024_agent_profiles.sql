-- The agent, as Sage knows them across every conversation.
--
-- Three layers of one account, per the coach brief:
--   1. the sign-up profile   structured facts entered once, as form fields:
--                            WFG or not, country, contract level, licensed
--                            states, life licensed, building a team. Sage
--                            reads these and never asks for them again.
--   2. the names             preferred_name (asked once, or set at sign-up)
--                            and workflow_display_name (asked once, the first
--                            time a workflow is handed to the Builder).
--   3. memory                what was said in earlier conversations and what
--                            Sage learned, so a new conversation is a
--                            continuation rather than a fresh intake.
--
-- One row per user. Keyed by user rather than org because a coach is a
-- relationship with a person; org_id is carried for row-level security.
-- Phone, email and legal name are deliberately absent: Sage never collects
-- them. The Builder does, when a workflow is actually built, and they live on
-- the diagnosis and the org.

create table agent_profiles (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null unique,
  org_id                uuid not null references orgs(id) on delete cascade,

  preferred_name        text,
  workflow_display_name text,

  -- null = not answered, which is different from "no".
  is_wfg                boolean,
  agency                text,
  country               text,
  contract_level        text,
  states_licensed       text[] not null default '{}',
  life_licensed         boolean,
  building_team         boolean,
  team_size             int check (team_size is null or team_size >= 0),

  -- { conversations: [{ id, startedAt, lastAt, turns: [{role, content}] }],
  --   facts: { practice, leadFlow, operations, goals, painPoints },
  --   handoffs: [{ at, headline }] }
  memory                jsonb not null default '{}'::jsonb,

  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create index on agent_profiles (org_id);

comment on table agent_profiles is
  'Sage''s view of one agent: the sign-up profile, the names, and memory across conversations. Never phone, email or legal name.';

alter table agent_profiles enable row level security;
alter table agent_profiles force row level security;

create policy org_access on agent_profiles
  for all
  using (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
  with check (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])));
