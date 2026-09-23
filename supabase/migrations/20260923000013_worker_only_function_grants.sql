-- The worker's functions, reachable only by the worker.
--
-- Supabase grants EXECUTE on every new function in `public` to `anon` and
-- `authenticated` through default privileges, which puts it on the internet at
-- /rest/v1/rpc/<name> the moment it is created.
--
-- `revoke all ... from public` does not undo that. PUBLIC and a named role are
-- different grantees: the revoke removes a grant nobody was given and leaves
-- the two that were. 0009 used that weaker form, which is why the linter found
-- `spend_since_all` callable by anon. The form that works is the one in
-- 0001_init.sql on set_current_org — revoke from `public, anon, authenticated`
-- by name.
--
-- spend_since_all is the one that mattered. It is SECURITY DEFINER, so RLS was
-- not standing behind it: any anonymous caller could read how much the whole
-- deployment had spent. The other three are SECURITY INVOKER and RLS did
-- protect them — an anonymous caller has no allowed orgs and so saw nothing —
-- but they are worker functions, every call site goes through withOrg() with
-- the service role, and a lock that is only RLS is one lock.
revoke all on function public.spend_since_all(timestamptz)
  from public, anon, authenticated;
grant execute on function public.spend_since_all(timestamptz) to service_role;

revoke all on function public.agent_spend_since(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.agent_spend_since(uuid, timestamptz) to service_role;

revoke all on function public.claim_due_enrollments(uuid, integer, integer)
  from public, anon, authenticated;
grant execute on function public.claim_due_enrollments(uuid, integer, integer) to service_role;

revoke all on function public.sms_segments_since(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.sms_segments_since(uuid, timestamptz) to service_role;

-- Deliberately NOT touched, and this note exists so nobody finishes the job:
--
--   app.allowed_orgs()   Every RLS policy calls it, and a policy runs as the
--                        caller. Revoking it from `authenticated` would make
--                        every signed-in request fail its own policy with a
--                        permission error. It is SECURITY DEFINER and callable
--                        by anon, which looks like the same finding — but it
--                        lives in `app`, which PostgREST does not expose, and
--                        what it returns to an anonymous caller is an empty
--                        array. It is granted correctly.
--
--   app.forbid_rewrite(), app.forbid_orphan_delete()
--                        Trigger functions. They are reached by the trigger
--                        machinery, not by a caller, and they error outside a
--                        trigger context.
--
--   public.team_ce_status(), public.team_members_set_ce()
--                        The same: they back the CE trigger on team_members.
