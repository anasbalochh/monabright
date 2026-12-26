-- A person at Monabright AI approves each registration before it goes to the
-- carriers, and a rejected one can be corrected and sent again.
--
-- registration_reviews: one row per decision, kept. The fingerprint is of the
-- details and messages that were on the approver's screen; the registration
-- job sends nothing whose details no longer match it, so an approval cannot be
-- carried over to something nobody looked at.
--
-- It is its own table, with no policy, because an org may write its own
-- a2p_registrations rows (policy org_access, for all), and an approval must
-- not be something the agent waiting for it can give themselves.

create table registration_reviews (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id) on delete cascade,
  registration_id uuid not null references a2p_registrations(id) on delete cascade,
  decision        text not null check (decision in ('approved', 'returned')),
  -- Why it was sent back. Shown to the agent.
  note            text,
  fingerprint     text not null,
  decided_by      uuid,
  decided_at      timestamptz not null default now()
);
create index on registration_reviews (org_id, registration_id, decided_at desc);

comment on table registration_reviews is
  'Monabright AI''s decision on an agent''s carrier registration, and exactly what was decided on. Written by the server only. Append-only.';

alter table registration_reviews enable row level security;
alter table registration_reviews force row level security;
-- No policy: only the service role reads or writes it.

create trigger registration_reviews_no_update
  before update on registration_reviews
  for each row execute function app.forbid_rewrite();

alter table a2p_registrations
  add column ready_at   timestamptz,
  add column correcting text check (correcting in ('brand', 'campaign'));

create index a2p_registrations_ready on a2p_registrations (ready_at)
  where ready_at is not null and status = 'draft';

comment on column a2p_registrations.ready_at is
  'When the agent checked their details and sent them for approval. Cleared by any later change, so it is checked again.';
comment on column a2p_registrations.correcting is
  'A new attempt after a rejection: which part the carriers refused, and so which part is corrected in place rather than made and paid for again.';
