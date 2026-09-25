-- A registration that is waiting on something is recorded, not refused.
--
-- a2p.register used to throw when anything was missing — most often a
-- website, which only the owner can supply — and the executor rolled back the
-- whole build with it. An owner with no website got no pipeline, no form and
-- no follow-up: seen in production. Texts cannot go out until a registration
-- clears whatever happens, so there is nothing to protect by refusing the rest.
--
-- 'blocked' is never submitted (submission reads 'draft' only), and it still
-- counts as the org's one live attempt, so a later build updates it rather
-- than starting a second.

alter table a2p_registrations drop constraint if exists a2p_registrations_status_check;
alter table a2p_registrations
  add constraint a2p_registrations_status_check
  check (status in ('blocked', 'draft', 'submitted', 'pending', 'approved', 'rejected'));

alter table a2p_registrations add column if not exists blocked_on text;

comment on column a2p_registrations.blocked_on is
  'What has to happen before this can be submitted, in the owner''s words. Null unless status = blocked.';
