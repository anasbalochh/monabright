-- Reading an agent's numbers off the WFG back office.
--
-- page_maps: where each number is on the portal's pages. One map for the
-- portal, shared by every agent: the pages are the same for everyone. Each
-- repair the model proposes and code verifies is a new version, so what the
-- map said on any day can be read back. Not an org table, so no org can read
-- it: only the server, with the service role.
--
-- wfg_sessions: an agent's signed-in session for the portal, encrypted with a
-- key that lives in the deployment's settings and never in the database. The
-- agent signs in themselves; their password is never stored.

create table page_maps (
  id         uuid primary key default gen_random_uuid(),
  portal     text not null check (portal in ('mywfg')),
  version    int  not null check (version >= 1),
  map        jsonb not null,
  -- Why this version exists: "first map", or which metric a repair fixed.
  reason     text not null,
  created_at timestamptz not null default now(),
  unique (portal, version)
);

comment on table page_maps is
  'Where each dashboard number is on the WFG back office pages. Versioned; a verified repair is a new version. Server only.';

alter table page_maps enable row level security;
alter table page_maps force row level security;
-- No policy: nothing but the service role reads or writes it.

create table wfg_sessions (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null unique references orgs(id) on delete cascade,
  -- AES-256-GCM: iv, auth tag and ciphertext, base64. Never the password.
  state_enc   text not null,
  last_run_at timestamptz,
  -- What the last run could not do, in words, e.g. "session expired".
  last_error  text,
  updated_at  timestamptz not null default now()
);

comment on table wfg_sessions is
  'An agent''s signed-in WFG portal session, encrypted with a key held outside the database. Never a password.';

alter table wfg_sessions enable row level security;
alter table wfg_sessions force row level security;

create policy org_access on wfg_sessions
  for all
  using (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
  with check (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])));
