-- Deleting an audience must not turn a targeted send into a send to everybody.
--
-- The previous migration hung triggers.segment_id off segments with ON DELETE
-- SET NULL, which reads as harmless and is not. Null on that column already
-- means something: "every contact". So deleting the group called Clients would
-- silently reaim the holiday text at the whole list — including the downline —
-- which is the exact failure segments were added to prevent, arriving by the
-- one route nobody would look at.
--
-- The code has a guard for a segment that has gone missing (it selects nobody),
-- but the foreign key made that unreachable: the id could never dangle, it was
-- nulled instead.
--
-- CASCADE is the fail-safe reading. A recurring send exists to reach a
-- particular group of people; with the group gone there is no send left to
-- make, and no send is a smaller mistake than the wrong send. The trigger row
-- goes, and its sequence — which is a thing in its own right — stays.
alter table triggers
  drop constraint triggers_segment_id_fkey;

alter table triggers
  add constraint triggers_segment_id_fkey
    foreign key (segment_id) references segments(id) on delete cascade;

comment on column triggers.segment_id is
  'Who it goes to. Null is every contact. Deleting the group deletes the send — because null already means everybody, so SET NULL here would silently widen the audience to the whole list.';
