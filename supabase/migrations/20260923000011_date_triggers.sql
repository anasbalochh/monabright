-- Date-driven triggers.
--
-- Until now this product had exactly one way for a follow-up to start: someone
-- enrolled a contact. Everything in the build library that begins on its own —
-- a policy coming up for renewal, a birthday, a licensing deadline three months
-- out — had nowhere to hang.
--
-- What this adds is the half of that which needs only data and a clock. A date
-- on a contact's record comes round, and a sequence starts. Deliberately not
-- the other half: a trigger on a stage changing, or a field being edited, needs
-- something to notice the change, and there is no surface in this product yet
-- where a stage changes. Building the table for it now and leaving it unfired
-- would be worse than not having it.

-- ------------------------------------------------------------------ triggers
create table triggers (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  name        text not null,

  -- date_field: a date held on the contact, plus an offset. "Ninety days
  --             before their licensing deadline."
  -- birthday:   month and day match, year ignored. Its own kind rather than a
  --             date_field with a flag, because the matching rule is genuinely
  --             different and the library already found the trap — a date
  --             reminder does not see a date of birth (WFB-GOT-004).
  kind        text not null check (kind in ('date_field', 'birthday')),

  -- Which key on contacts.custom holds the date. ISO 'YYYY-MM-DD' strings.
  source_field text not null,

  -- Negative fires before the date, positive after, zero on the day. The
  -- library's licensing watch is -90; a birthday is 0.
  offset_days int not null default 0,

  -- What starts when it fires.
  sequence_id uuid not null references sequences(id) on delete cascade,

  -- The business's own zone, not the contact's, and this is a real choice.
  -- A birthday is the contact's day, so their zone would be more correct for
  -- that one — but a licensing deadline is the agent's day, an agent working
  -- one timezone with contacts across four would get their own automation
  -- firing at times they cannot predict, and a sweep that computed a local
  -- date per contact could not use an index. One business day, stated plainly.
  timezone    text not null default 'America/New_York',

  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
create index on triggers (org_id);
-- The sweep's only hot query: this org's live triggers.
create index triggers_active_idx on triggers (org_id) where active;

comment on table triggers is
  'A date on a contact record coming round, and the sequence it starts. Date-driven only: nothing here watches for a change.';
comment on column triggers.timezone is
  'The business day, not the contact''s. An agent whose automation fires on their own clock can predict it.';

-- ------------------------------------------------------------ what has fired
--
-- The table that makes this safe to run often.
--
-- Without it the sweep is wrong in both directions at once. Run hourly, it
-- would enrol the same contact twenty-four times on the day their date comes
-- round. And the obvious guard — the unique (sequence_id, contact_id) on
-- enrollments — is worse than no guard, because it holds forever: a birthday
-- sequence would fire once in a contact's life and never again, silently, and
-- the year it stopped would be nobody's bug.
--
-- So an occurrence is named. '2027' for a birthday, '2027-03-14' for a dated
-- one. Firing the same occurrence twice is a lost insert, not a duplicate; the
-- same trigger next year is a different occurrence and fires normally.
create table trigger_fires (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  trigger_id  uuid not null references triggers(id) on delete cascade,
  contact_id  uuid not null references contacts(id) on delete cascade,

  -- Which occurrence this was. Opaque text on purpose: the two kinds name
  -- theirs differently and a date column would force birthdays to invent one.
  occurrence  text not null,

  fired_at    timestamptz not null default now(),
  unique (trigger_id, contact_id, occurrence)
);
create index on trigger_fires (org_id);

comment on table trigger_fires is
  'One row per trigger, contact and occurrence. The unique constraint is what makes the sweep safe to run every hour.';
comment on column trigger_fires.occurrence is
  'Names the instance: the year for a birthday, the resolved date for a dated trigger. Next year is a different occurrence.';

-- ---------------------------------------------------------------------- RLS
do $$
declare t text;
begin
  foreach t in array array['triggers', 'trigger_fires']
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

-- A date cast that returns null instead of raising.
--
-- contacts.custom is free-form jsonb filled by imports and forms, so a value
-- that is not a date is expected rather than exceptional. Without this, one
-- contact with "n/a" in a date field aborts the whole sweep for that org —
-- every other contact silently missing their trigger because of one bad row.
create or replace function public.safe_date(p_text text)
returns date
language plpgsql
stable
set search_path = ''
as $fn$
begin
  return p_text::date;
exception when others then
  return null;
end;
$fn$;

-- ------------------------------------------------------------- the due query
--
-- Finds the contacts a trigger is due for today, in the business's own zone.
--
-- In SQL rather than in the worker for one reason: the alternative is reading
-- every contact into memory to compare a date, on every sweep, forever. A
-- growing book of business would turn a cheap job into an expensive one and
-- nobody would notice until it was slow.
--
-- Contacts whose date is missing or unparseable are skipped rather than
-- guessed at. A malformed date of birth is a data problem to surface, not a
-- reason to text someone on the wrong day.
create or replace function public.contacts_due_for_trigger(
  p_trigger_id uuid,
  p_org        uuid,
  p_now        timestamptz default now()
)
returns table (contact_id uuid, occurrence text)
language plpgsql
stable
set search_path = ''
as $$
declare
  t            public.triggers%rowtype;
  v_local_date date;
begin
  -- Matched on the org as well as the id, and that is not belt and braces.
  -- The worker reaches this holding service_role, which carries BYPASSRLS, so
  -- the policy above does not run on that path. A trigger id from another
  -- tenant would otherwise return that tenant's contacts.
  select * into t from public.triggers where id = p_trigger_id and org_id = p_org and active;
  if not found then
    return;
  end if;

  -- "Today" for this business, then shifted by the offset: a trigger set to
  -- fire 90 days early is asking which dates are 90 days from now.
  v_local_date := (p_now at time zone t.timezone)::date - t.offset_days;

  if t.kind = 'birthday' then
    return query
      select c.id,
             -- The year is the occurrence: one firing per contact per year.
             to_char(v_local_date, 'YYYY')
      from public.contacts c
      where c.org_id = t.org_id
        and (c.custom ->> t.source_field) is not null
        and public.safe_date(c.custom ->> t.source_field) is not null
        and to_char(public.safe_date(c.custom ->> t.source_field), 'MM-DD')
            = to_char(v_local_date, 'MM-DD');
  else
    return query
      select c.id,
             to_char(v_local_date, 'YYYY-MM-DD')
      from public.contacts c
      where c.org_id = t.org_id
        and public.safe_date(c.custom ->> t.source_field) = v_local_date;
  end if;
end;
$$;

comment on function public.contacts_due_for_trigger is
  'Contacts a trigger is due for today, in the business timezone, with the occurrence key that makes a re-fire idempotent.';
comment on function public.safe_date is
  'Date cast that yields null on anything unparseable. contacts.custom is free-form, so one bad row must not abort a sweep.';
