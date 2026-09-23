-- The consent log has to be append-only against EVERY caller.
--
-- It already had a restrictive RLS policy saying so. That policy is real but
-- it is not enough: RLS does not apply to a role with BYPASSRLS, and the
-- worker path runs as service_role, which has it. So the one path that writes
-- consent rows was also the one path that could rewrite them — and "declined"
-- quietly becoming "granted" is the single worst thing that could happen to
-- this table.
--
-- Triggers are not bypassed by BYPASSRLS. That is the whole reason this
-- migration exists. The RLS policies stay: they refuse earlier and with a
-- better message for a JWT-scoped caller.

create or replace function app.forbid_rewrite()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'append-only: % on % is not permitted', tg_op, tg_table_name
    using errcode = 'check_violation',
          hint = 'Consent and snapshot history are evidence. Write a new row instead.';
end
$$;

comment on function app.forbid_rewrite is
  'Refuses UPDATE on append-only tables, for every role including BYPASSRLS ones.';

/**
 * Deleting consent is different from rewriting it.
 *
 * Rewriting fabricates evidence. Deleting removes it — which is also what a
 * legitimate erasure looks like when an org or a contact is deleted and the
 * foreign key cascades. So a direct delete is refused, and a cascade is
 * allowed: by the time the cascade fires, the contact it belonged to is
 * already gone from this transaction's view.
 */
create or replace function app.forbid_orphan_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.contacts c where c.id = old.contact_id) then
    raise exception 'append-only: consent rows cannot be deleted while the contact exists'
      using errcode = 'check_violation',
            hint = 'Record an opt-out as a new row. Erasure happens by deleting the contact.';
  end if;
  return old;
end
$$;

create trigger consents_no_update
  before update on consents
  for each row execute function app.forbid_rewrite();

create trigger consents_no_direct_delete
  before delete on consents
  for each row execute function app.forbid_orphan_delete();

-- Snapshots are the dashboard's history. The same argument applies: a reading
-- that is quietly corrected is worse than one that is visibly wrong.
create trigger snapshots_no_update
  before update on snapshots
  for each row execute function app.forbid_rewrite();
