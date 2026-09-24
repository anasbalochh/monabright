-- Who a message goes to, and sends that come round on a calendar.
--
-- These arrive together because apart they are each half a feature. A
-- recurring send with no way to say who it is for goes to everybody, which for
-- a holiday message means texting the agents on your own downline alongside
-- your clients — the build library calls that out specifically (WFB-ARC-011:
-- "filter out agents unless the owner wants them included", WFB-ARC-014:
-- "filter to licensed agents so recruits still studying are not pulled in").
--
-- And a segment with nothing to drive it is a saved search nobody opens.

-- ----------------------------------------------------------- who it goes to
--
-- A named, saved filter over contacts.
--
-- Over CONTACTS, and not over team_members, and that is a real decision rather
-- than a convenience. Consent, STOP and quiet hours all hang off a contact,
-- and messages.contact_id is not null — so a second audience that could be
-- messaged directly would be a path around every one of those checks. A
-- downline agent who receives texts is a contact of the business; the roster
-- holds what they are paid and licensed for, which is a different question
-- from whether they may be texted.
create table segments (
  id      uuid primary key default gen_random_uuid(),
  org_id  uuid not null references orgs(id) on delete cascade,
  name    text not null,

  /**
   * The filter, as data.
   *
   *   {"stage": "Client"}                  currently at this pipeline stage
   *   {"source": "form:"}                  arrived this way (prefix match)
   *   {"custom": {"key": "role",
   *               "equals": "agent"}}      a field the build defined
   *   {"notCustom": {"key": "role",
   *                  "equals": "agent"}}   and the inverse, for "not the agents"
   *
   * Deliberately small. Every clause here is something the product already
   * knows for certain about a contact; a filter language that could express
   * more than the data supports would produce empty segments that look like
   * bugs.
   */
  filters jsonb not null default '{}'::jsonb,

  created_at timestamptz not null default now(),
  unique (org_id, name)
);
create index on segments (org_id);

comment on table segments is
  'A saved filter over contacts. Over contacts and not team_members because consent, STOP and quiet hours all hang off a contact.';

-- ------------------------------------------------ sends that come round
--
-- Two more trigger kinds rather than a mechanism of their own. A recurring
-- send asks the same question the date sweep already asks once a day — is
-- today the day — so it reuses the sweep, the firing record, and the
-- occurrence key that keeps a run-twice from sending twice.
alter table triggers
  drop constraint triggers_kind_check;

alter table triggers
  add constraint triggers_kind_check
    check (kind in ('date_field', 'birthday', 'stage_change',
                    'recurring_yearly', 'recurring_weekly'));

alter table triggers
  -- Yearly: the fixed date it lands on. The library is firm that these are
  -- fixed dates only — no moving holidays — because a rule that computes
  -- Easter is a rule somebody has to maintain.
  add column on_month int check (on_month between 1 and 12),
  add column on_day   int check (on_day between 1 and 31),
  -- Weekly: 0 is Sunday, matching Postgres and JavaScript both.
  add column on_weekday int check (on_weekday between 0 and 6),
  -- Who it goes to. Null means every contact, which is right for a business
  -- whose whole list is clients and wrong the moment they recruit anybody —
  -- so the build asks.
  add column segment_id uuid references segments(id) on delete set null;

-- Each kind needs its own input, and a row that satisfies none can never fire.
alter table triggers
  add constraint triggers_kind_has_its_input_v2 check (
    (kind in ('date_field', 'birthday') and source_field is not null)
    or (kind = 'stage_change' and on_stage is not null)
    or (kind = 'recurring_yearly' and on_month is not null and on_day is not null)
    or (kind = 'recurring_weekly' and on_weekday is not null)
  );

alter table triggers drop constraint triggers_kind_has_its_input;

create index triggers_recurring_idx on triggers (org_id)
  where active and kind in ('recurring_yearly', 'recurring_weekly');

comment on column triggers.on_month is
  'Yearly sends land on a fixed date. No moving holidays — a rule that computes Easter is a rule somebody has to maintain.';
comment on column triggers.segment_id is
  'Who it goes to. Null is every contact, which stops being right the moment the business recruits anybody.';

-- ---------------------------------------------------------------------- RLS
do $$
declare t text;
begin
  foreach t in array array['segments']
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
