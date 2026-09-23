-- Appointments, and reminders that count backwards from one.
--
-- Everything in this product so far runs forwards: a contact is enrolled and
-- the next step is owed so many hours later. An appointment reminder is the
-- other direction — "two hours before" — and a sequence cannot say that. The
-- build library is specific about it: reminders count from the real booked
-- time, not from when anything was set up.
--
-- So this is its own mechanism rather than a sequence with negative waits.
-- The difference is not cosmetic: when somebody moves a meeting, every
-- reminder that has not gone out yet has to move with it, and the ones already
-- sent must not go again. That is a property of the appointment, and it is
-- expressible here and not in an enrolment.

create table appointments (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references orgs(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,

  starts_at  timestamptz not null,

  /**
   * What kind of meeting, in the owner's words: "intro call", "policy review".
   * Free text because every practice names these differently and normalising
   * them into a list of ours would be inventing a fact about how they work.
   */
  kind       text not null default 'call',

  -- The video link or the address. Whatever the contact needs to turn up.
  location   text,

  -- The CONTACT's zone, not the business's.
  --
  -- The opposite choice from triggers, and deliberately. A date trigger asks
  -- "is today the day" for a business, so the business's day is right. A
  -- reminder says a time out loud to a person — "your call is at 3pm" — and
  -- 3pm has to mean 3pm where they are. An agent licensed in four states has
  -- contacts in four zones.
  timezone   text not null default 'America/New_York',

  -- scheduled until the agent says otherwise. showed and no_show are applied
  -- by hand after the fact; the library is explicit that nothing can know
  -- whether somebody turned up.
  status     text not null default 'scheduled'
               check (status in ('scheduled', 'showed', 'no_show', 'cancelled')),

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on appointments (org_id);
create index appointments_upcoming_idx on appointments (org_id, starts_at)
  where status = 'scheduled';

comment on table appointments is
  'A booked meeting. status is applied by hand afterwards — nothing here can know whether somebody turned up.';
comment on column appointments.timezone is
  'The contact''s zone. A reminder says a time out loud to a person, and 3pm has to mean 3pm where they are.';

-- ------------------------------------------------------- the reminders
--
-- Materialised per appointment rather than computed from a template at send
-- time, for two reasons that both come from moving a meeting.
--
-- A row can record that it was already sent, which a computed time cannot —
-- and the rule "reschedule moves what has not gone out, and never resends
-- what has" is then a plain update with a WHERE clause instead of a
-- reconstruction of history.
create table appointment_reminders (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  appointment_id uuid not null references appointments(id) on delete cascade,

  -- Negative is before the meeting, which is what almost all of them are.
  -- Kept alongside due_at so a reschedule can recompute without re-deriving
  -- what this reminder was for.
  offset_minutes int not null,

  -- starts_at + offset. What the sweep actually looks at, so it is indexed
  -- rather than computed per row on every pass.
  due_at         timestamptz not null,

  body           text not null,

  -- Null until it goes out. The whole idempotency story is this column plus
  -- the unique index below.
  sent_at        timestamptz,
  created_at     timestamptz not null default now(),

  -- One reminder per offset per appointment. A rebuild that re-materialises
  -- the schedule finds the existing rows rather than doubling them.
  unique (appointment_id, offset_minutes)
);
create index on appointment_reminders (org_id);

-- The sweep's only hot query: what is due and has not gone. Partial, so it
-- stays small no matter how many appointments have been and gone.
create index appointment_reminders_due_idx on appointment_reminders (due_at)
  where sent_at is null;

comment on table appointment_reminders is
  'One row per reminder per appointment. Materialised rather than computed so a reschedule can move what has not sent and leave what has.';

-- ---------------------------------------------------------------------- RLS
do $$
declare t text;
begin
  foreach t in array array['appointments', 'appointment_reminders']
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

-- -------------------------------------------- the schedule a build produces
--
-- The offsets and wording an org's appointments get, stored once. An
-- appointment materialises its own reminders from this at booking time.
--
-- On the org rather than in its own table: it is one schedule per business,
-- the same shape as notification_settings, and a table with one row per org
-- is a table pretending to be a column.
alter table orgs
  add column appointment_reminders jsonb not null default '[]'::jsonb;

comment on column orgs.appointment_reminders is
  'The reminder schedule appointments are built from: [{offsetMinutes, body}]. Negative offsets are before the meeting.';
