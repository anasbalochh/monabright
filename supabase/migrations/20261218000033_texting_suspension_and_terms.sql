-- Pausing one agent's texting, and the terms each agent agrees to.
--
-- texting_suspensions: Monabright AI can stop one agent's texts without
-- touching anyone else's. The send gate reads it before every text, and the
-- registration job skips a suspended agent. Only our own sending stops: the
-- agent's Twilio sub-account stays open, so a lead's STOP is still received
-- and recorded. A row per suspension, kept after it is lifted.
--
-- It is its own table rather than a column on orgs because an org may write
-- its own orgs row (policy org_access, for all), and a suspension must not be
-- something the suspended agent can clear.
--
-- terms_acceptances: what an agent agreed to, in the exact words they were
-- shown, when, and from where. The agent, not Monabright AI, is responsible
-- for having consent from everyone they text, so this is evidence: rows are
-- added, never changed.

create table texting_suspensions (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs(id) on delete cascade,
  active       boolean not null default true,
  -- Shown to the agent.
  reason       text not null,
  suspended_by uuid,
  suspended_at timestamptz not null default now(),
  lifted_by    uuid,
  lifted_at    timestamptz
);
create index on texting_suspensions (org_id);
create unique index texting_suspensions_one_active on texting_suspensions (org_id) where active;

comment on table texting_suspensions is
  'An agent whose texting Monabright AI has paused (active), and past pauses. Written by the server only.';

alter table texting_suspensions enable row level security;
alter table texting_suspensions force row level security;
-- No policy: only the service role reads or writes it.

create table terms_acceptances (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  user_id     uuid,
  version     text not null,
  -- The words beside the box, not a pointer to them: wording changes.
  wording     text not null,
  ip          text,
  user_agent  text,
  accepted_at timestamptz not null default now()
);
-- Once per account and version: agreeing twice is the same agreement.
create unique index terms_acceptances_once on terms_acceptances (org_id, version);

comment on table terms_acceptances is
  'Each time an agent agreed to the account terms: the version, the exact words shown, when, and from where. Append-only.';

alter table terms_acceptances enable row level security;
alter table terms_acceptances force row level security;
-- No policy: only the service role reads or writes it.

create trigger terms_acceptances_no_update
  before update on terms_acceptances
  for each row execute function app.forbid_rewrite();
