-- Conversations, kept somewhere that survives the next request.
--
-- Until now a session lived in a Map inside the server process. That was
-- honest for one long-running server and is fatal on a serverless host: each
-- request may land on a fresh instance, so the session created by POST
-- /api/sessions is simply not there when the next turn arrives. The owner
-- would be told "that conversation has expired" in the middle of answering
-- question four, with nothing wrong and nothing logged.
--
-- So the conversation goes in the database. It is the same shape it was in
-- memory — the history, the diagnosis draft being assembled, the plan, the
-- board — written as one document because it is read and written as one.
-- Splitting it into columns would buy queries nobody runs.
create table coach_sessions (
  id         uuid primary key,

  /**
   * The org this conversation is building for.
   *
   * Deliberately NOT a foreign key. A session's org id is minted when the
   * conversation starts and the org row is only written on the first live
   * turn — and in demo mode no org row is ever written at all. A constraint
   * here would refuse the very first insert, which is the one that matters.
   */
  org_id     uuid not null,

  /** 'live' or 'demo'. Kept out of the document so a sweep can see it. */
  mode       text not null check (mode in ('live', 'demo')),

  /** The whole session. Read and written as one thing, so stored as one. */
  data       jsonb not null,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  /**
   * When this stops being a conversation and becomes clutter.
   *
   * An hour, which is what the in-memory version allowed and is generous for
   * one sitting. Enforced on read as well as by the sweep: a row that is past
   * its time must not answer, whether or not anything has got round to
   * deleting it.
   */
  expires_at timestamptz not null
);

create index coach_sessions_expiry on coach_sessions (expires_at);

comment on table coach_sessions is
  'Coach conversations. In the database rather than in memory because a serverless request may land on any instance, and a session in one process is not there for the next request.';

-- ---------------------------------------------------------------------- RLS
--
-- On and forced, like every other table. Nothing reaches this except the
-- worker path, which holds the service role and addresses rows by an id the
-- browser already has — a session id IS the capability, the way a signed
-- cookie would be. The policy is here so that a future anon or authenticated
-- caller gets nothing rather than everything.
alter table coach_sessions enable row level security;
alter table coach_sessions force row level security;

create policy org_access on coach_sessions
  for all
  using (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])))
  with check (org_id = any (coalesce((select app.allowed_orgs()), '{}'::uuid[])));
