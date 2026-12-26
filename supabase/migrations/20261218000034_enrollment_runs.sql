-- Which time round a follow-up is.
--
-- A contact is in a sequence once (enrollments is unique on sequence and
-- contact), so a weekly, yearly or birthday send restarts the enrollment they
-- already have. The send gate sends each message once, by a key made from the
-- enrollment and the step, and after a restart that key was the same as last
-- time: every repeating send went out the first time and never again. The run
-- is now part of the key.
--
-- 1 for everyone already enrolled, so a message they have had keeps its key.

alter table enrollments
  add column run integer not null default 1 check (run >= 1);

comment on column enrollments.run is
  'How many times this contact has been started on this sequence. Part of the key that stops a message going twice.';
