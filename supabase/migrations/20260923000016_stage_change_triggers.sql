-- Follow-up that starts when a lead moves.
--
-- The date sweep answered "has a date come round". This answers the other
-- half, and it is the half most of the build library runs on: a lead is marked
-- a no-show, says they are thinking it over, or becomes a client — and
-- something should happen because of it.
--
-- It could not be built before for a plain reason: nothing in this product
-- ever changed a stage. `opportunities` had no rows at all, so there was no
-- event to hang a trigger on. Now a lead has a position on a board and moving
-- them writes it down, which is what makes this possible.
--
-- Note what it is NOT: a tag. The build library is written around stage tags
-- because that is what the other CRM had, and a tag there was a thing you
-- added and had to remember to remove — WFB-GOT-003 is a whole entry about
-- workflows that silently stop firing because an old tag was left on. A stage
-- is a position, not a label: a lead is in exactly one, moving them out is
-- implicit, and re-entry works without anybody tidying up after themselves.

alter table triggers
  drop constraint triggers_kind_check;

alter table triggers
  add constraint triggers_kind_check
    check (kind in ('date_field', 'birthday', 'stage_change'));

-- Only the date kinds read a field off the contact. A stage trigger watches a
-- position, so this stops being required rather than being filled with a
-- placeholder that means nothing.
alter table triggers
  alter column source_field drop not null;

-- The stage whose arrival fires it, by name.
--
-- By name rather than by stage id, deliberately. A build can create the
-- trigger and the pipeline in one plan without threading ids between two
-- actions, and a renamed stage is a visible break — the trigger stops matching
-- and somebody notices — where a dangling id would be a trigger that silently
-- never fires again.
alter table triggers
  add column on_stage text;

-- Every trigger has to be answerable. A date kind needs a field to read; a
-- stage kind needs a stage to watch. Neither is optional for its own kind, and
-- a row that satisfies neither is a trigger that can never fire.
alter table triggers
  add constraint triggers_kind_has_its_input check (
    (kind in ('date_field', 'birthday') and source_field is not null)
    or (kind = 'stage_change' and on_stage is not null)
  );

create index triggers_stage_idx on triggers (org_id, on_stage) where active and kind = 'stage_change';

comment on column triggers.on_stage is
  'The stage whose arrival fires this, by name. A renamed stage breaks the match visibly; a dangling id would fail silently.';
