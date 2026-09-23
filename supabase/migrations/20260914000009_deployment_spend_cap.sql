-- Spend across the whole deployment, not one tenant.
--
-- agent_spend_since() sums for a single org, which is the right shape for a
-- production tenant and the wrong one for what is actually spending money
-- today: every Coach session mints a throwaway org_id, so the per-org cap
-- resets on every conversation and has never once fired. Measured: 35 orgs,
-- 209 calls, most any single org reached was $1.63 against a $2 cap.
--
-- Returns a scalar, never rows. It is deliberately not a general unscoped read
-- path -- nothing here can be used to see another tenant's data, only the total
-- amount of money the deployment has spent.
create or replace function public.spend_since_all(p_since timestamptz)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(r.cost_usd), 0)::numeric
  from public.agent_runs r
  where r.created_at >= p_since;
$$;

comment on function public.spend_since_all is
  'Total spend across every org since a point in time. Backs the deployment-wide daily cap, which is the one that actually protects the credit balance while sessions are anonymous.';

revoke all on function public.spend_since_all(timestamptz) from public;
grant execute on function public.spend_since_all(timestamptz) to service_role;
