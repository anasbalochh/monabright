-- Who may call the worker's functions.
--
-- Supabase grants EXECUTE on new functions in `public` to `anon` and
-- `authenticated` through default privileges. That means a function is
-- reachable from the internet at /rest/v1/rpc/<name> the moment it is created,
-- unless something takes the grant away.
--
-- `revoke all ... from public` does NOT take it away. PUBLIC and a named role
-- are different grantees, so the revoke removes the one nobody was given and
-- leaves the two that were. The pattern that works is in 0001_init.sql, on
-- set_current_org: revoke from `public, anon, authenticated` by name.
--
-- The two functions below back the date sweep. They are SECURITY INVOKER, so
-- RLS already means an anonymous caller sees nothing through them — this is
-- the second lock rather than the first. Only the worker calls them, and the
-- worker holds service_role.
revoke all on function public.contacts_due_for_trigger(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.contacts_due_for_trigger(uuid, uuid, timestamptz)
  to service_role;

revoke all on function public.safe_date(text) from public, anon, authenticated;
grant execute on function public.safe_date(text) to service_role;
