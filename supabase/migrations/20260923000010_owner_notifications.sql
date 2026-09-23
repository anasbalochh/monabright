-- The internal text to the owner.
--
-- This is the half of the build library that had nowhere to land. Nearly every
-- proven pattern ends the same way: the automation does what it can, and then
-- it tells the agent to pick up the phone. The library is blunt about why
-- (WFB-RUL-004) — never use a task step, send the owner a text, because agents
-- work from their phones and a task list does not get done.
--
-- Without this, a pattern like "no show recovery" could be provisioned as two
-- text messages and then simply stop, with the one step that actually recovers
-- the meeting missing and nobody told.
--
-- Note what this is NOT: a new channel. An alert to the owner is an ordinary
-- SMS over the same registered number. What differs is who receives it, so
-- that is a separate column — `audience` — rather than a value smuggled into
-- `channel`. Transport and recipient are different questions and conflating
-- them is how a conversation view ends up showing a lead a message that was
-- never sent to them.

-- ------------------------------------------------------- where alerts go
--
-- One row per org. The phone is the owner's own mobile, taken verbatim from
-- the approved Diagnosis — the same number the A2P registration was filed
-- with, because that is the number the owner has already confirmed is theirs.
create table notification_settings (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  phone      text not null,

  -- Off is a real state, not an absence. An owner who turns alerts off has
  -- said something, and a build that quietly re-enables them next time would
  -- be overriding them.
  enabled    boolean not null default true,

  -- The owner's own zone, so a 9pm cut-off means 9pm where they are. Same
  -- default as contacts.timezone, and the same honest limitation: it is a
  -- default, not something anyone told us, until the Coach asks.
  timezone   text not null default 'America/New_York',

  -- Whether the quiet-hours window applies to this owner's own alerts.
  --
  -- Defaulted on, and it is a real question rather than a formality. The
  -- library's whole argument for the internal text is that it arrives at the
  -- moment the agent can act (WFB-RUL-004), and holding a lead alert until
  -- 8am blunts that. But a 3am text about a no-show helps nobody, and an
  -- agent who cannot switch their own business off stops trusting the system.
  -- So it is stored, defaulted to the safe answer, and the owner can change it.
  quiet_hours boolean not null default true,

  -- The owner texting STOP. Honoured exactly like any other opt-out: the
  -- carrier requires it and it does not matter that this is their own system.
  -- Separate from `enabled` because they mean different things — one is a
  -- preference, the other is a withdrawal we may not undo from our side.
  opted_out_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- One destination per org. Two-owner accounts route by lead source in the
  -- build library, and that needs a lead source concept this product does not
  -- have yet — so one owner now, honestly, rather than a column nothing fills.
  unique (org_id)
);
create index on notification_settings (org_id);

comment on table notification_settings is
  'Where an internal alert goes. One row per org: the owner''s own mobile, taken verbatim from the approved Diagnosis.';
comment on column notification_settings.opted_out_at is
  'The owner sent STOP. Honoured like any other opt-out, and not clearable by a build.';

-- --------------------------------------------------- who a message was for
--
-- Defaulted to 'contact' so every row already written keeps its meaning. An
-- alert carries the contact it is about, which is what makes "Marcus replied"
-- possible — but it was sent to the owner, and a conversation view that cannot
-- tell the difference would show the lead messages they never received.
alter table messages
  add column audience text not null default 'contact'
    check (audience in ('contact', 'owner'));

comment on column messages.audience is
  'Who actually received this. An owner alert still carries the contact it is about, so contact_id alone cannot tell them apart.';

-- A sequence step that nudges the owner instead of the lead. Same reasoning:
-- the step is still an SMS, it just goes somewhere else.
alter table sequence_steps
  add column audience text not null default 'contact'
    check (audience in ('contact', 'owner'));

comment on column sequence_steps.audience is
  'contact: the lead gets it. owner: an internal text to the agent, the step that ends most patterns in the build library.';

-- ---------------------------------------------------------------------- RLS
--
-- Same shape as every other tenant table. force row level security matters
-- because the owner of the table would otherwise be exempt from its own policy.
do $$
declare t text;
begin
  foreach t in array array['notification_settings']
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
