-- A2P 10DLC registration.
--
-- The gap this closes is the one that made everything above it theoretical.
-- Sequences were provisioned, alerts were wired, triggers fired — and not one
-- message could legally leave, because no carrier had ever been told who this
-- business is. `orgs.campaign_status` has been 'none' on every row since the
-- schema was created, and nothing in the product could change it.
--
-- Two things happen here.
--
-- 1. The business details a registration needs move onto `orgs`.
--
--    They were only ever in the Diagnosis, which meant the Builder would have
--    had to retype a legal name and a registered address into an action's
--    arguments. Carriers reject a brand whose name does not match tax records
--    exactly, so a model in that path is a model in a position to fail the
--    registration by tidying a suffix. Code copies them from the approved
--    Diagnosis instead — the same reasoning that keeps the Privacy Policy and
--    Terms free of model-written text.
--
-- 2. A registration becomes a record with a lifecycle, not a boolean.
--
--    Carrier review takes days to weeks and can come back rejected with a
--    reason. A status column alone cannot answer "what did we actually submit,
--    and what did they object to" — and that is the question being asked when
--    a client's launch is a week late.

-- ------------------------------------------------- the details a brand needs
--
-- Nullable, because an org exists from the first Coach turn and these arrive
-- only when a Diagnosis is approved. `registrationGaps()` in @monabright/shared
-- is what turns a null here into a sentence the owner can act on.
alter table orgs
  add column address_line1 text,
  add column address_line2 text,
  add column city          text,
  add column state         text,
  add column postal_code   text,
  -- Carriers check that this resolves and describes the business. A form page
  -- is not a substitute, and registering with a dead link is a rejection.
  add column website       text,
  add column contact_name  text,
  add column contact_email text,
  add column contact_phone text;

comment on column orgs.website is
  'Must be live before submission. Carriers follow it, and a dead link is a rejection that costs weeks.';

-- ------------------------------------------------------------ registrations
create table a2p_registrations (
  id      uuid primary key default gen_random_uuid(),
  org_id  uuid not null references orgs(id) on delete cascade,

  -- draft      created by a build, not yet sent anywhere
  -- submitted  handed to the registrar, no decision yet
  -- pending    the registrar acknowledged it and is reviewing
  -- approved   traffic may flow
  -- rejected   with a reason, and a new attempt is a new row
  status  text not null default 'draft'
            check (status in ('draft', 'submitted', 'pending', 'approved', 'rejected')),

  -- What the registrar calls it, once it exists. Null until submitted.
  brand_id     text,
  campaign_id  text,

  -- The brand tier the registrar assigned, which is the one that decides the
  -- sending ceiling. Distinct from orgs.brand_tier, which until a decision
  -- comes back holds what the OWNER said their entity type is — a claim, not a
  -- registration. Keeping them apart is the point: sizing a sequence against a
  -- claim is a guess, and it should be visible as one.
  assigned_tier app.brand_tier,

  use_case    text not null check (use_case in ('customer_care', 'marketing', 'mixed')),
  description text not null,

  -- Verbatim copies of messages the client will actually send, taken from the
  -- sequences that were built. Carriers compare these against real traffic.
  sample_messages jsonb not null default '[]'::jsonb,

  -- How someone opts in, and where the wording lives. Both are followed by a
  -- reviewer, and a campaign whose policy page does not carry the clauses on
  -- the opt-in box is the most common rejection there is.
  opt_in_description text not null,
  privacy_url text not null,
  terms_url   text not null,

  -- Exactly what was sent, kept whole. A status column cannot answer "what did
  -- they object to" three weeks later; this can.
  payload jsonb not null default '{}'::jsonb,

  rejection_reason text,
  submitted_at timestamptz,
  decided_at   timestamptz,
  created_at   timestamptz not null default now()
);
create index on a2p_registrations (org_id, created_at desc);

-- One live attempt at a time, and history kept.
--
-- A rejected registration is not deleted — the reason is the most useful thing
-- anyone has when preparing the next attempt — so the constraint excludes it
-- rather than covering every row.
create unique index a2p_one_live_per_org
  on a2p_registrations (org_id)
  where status <> 'rejected';

comment on table a2p_registrations is
  'One A2P brand and campaign submission, with what was sent and what came back. Rejected attempts are kept; the reason is the next attempt''s best input.';
comment on column a2p_registrations.assigned_tier is
  'The tier the registrar gave. orgs.brand_tier holds what the owner claimed until this arrives.';

-- ---------------------------------------------------------------------- RLS
do $$
declare t text;
begin
  foreach t in array array['a2p_registrations']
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
