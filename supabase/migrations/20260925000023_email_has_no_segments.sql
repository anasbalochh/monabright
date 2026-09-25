-- An email has no SMS segments.
--
-- messages.segments was checked >= 1, and the send path writes 0 for email —
-- correctly: segments are the carrier's billing unit, and counting one per
-- email would put email traffic against the SMS daily cap. So every email
-- insert failed, the sequence runner reported the org as failed every minute,
-- and no email follow-up step was ever recorded. Found by building a CRM in
-- production and watching the runner. The in-memory test database has no
-- check constraints, which is how it went unseen.

alter table messages drop constraint if exists messages_segments_check;
alter table messages
  add constraint messages_segments_check
  check ((channel = 'email' and segments >= 0) or (channel = 'sms' and segments >= 1));
