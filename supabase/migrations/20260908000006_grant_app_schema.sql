-- Every RLS policy calls app.allowed_orgs(). Nobody could call it.
--
-- The initial migration created schema `app` and the function inside it, and
-- granted EXECUTE on the function — but never granted USAGE on the schema.
-- EXECUTE on a function you cannot reach is not permission to call it, so
-- policy evaluation failed with "permission denied for schema app" for every
-- role that is subject to RLS.
--
-- Which is to say: the tenant isolation this project is built around did not
-- work for a signed-in user at all. It surfaced the first time a real account
-- was created rather than in any test, because the tests had reached the
-- policies as a role that owns the schema.
--
-- USAGE is not a loosening. The function is SECURITY DEFINER and reads only
-- the caller's own JWT claims; it cannot be made to return another tenant's
-- orgs. Without this grant the policies cannot run; with it they can.

grant usage on schema app to anon, authenticated, service_role;

grant execute on function app.allowed_orgs() to anon, authenticated, service_role;

comment on schema app is
  'Internal helpers read by RLS policies. USAGE is required for the policies to evaluate.';
