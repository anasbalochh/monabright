-- Claiming work for the sequence runner.
--
-- Two runners must never pick up the same enrollment: a duplicate send is a
-- real message to a real person, and the idempotency key only catches it after
-- the fact. SKIP LOCKED is what makes the claim safe under concurrency.
--
-- The claim also takes a lease — next_run_at is pushed forward as the rows are
-- taken. If the runner crashes mid-batch the work is not lost and not sent
-- twice; it simply becomes due again when the lease expires. The runner sets
-- the real next_run_at when it finishes each enrollment.

create or replace function public.claim_due_enrollments(
  p_org uuid,
  p_limit int default 50,
  p_lease_minutes int default 5
)
returns setof enrollments
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return query
  update public.enrollments e
     set next_run_at = now() + make_interval(mins => p_lease_minutes)
   where e.id in (
     select inner_e.id
       from public.enrollments inner_e
      where inner_e.org_id = p_org
        and inner_e.status = 'active'
        and inner_e.next_run_at <= now()
      order by inner_e.next_run_at
        for update skip locked
      limit p_limit
   )
  returning e.*;
end
$$;

comment on function public.claim_due_enrollments is
  'Atomically leases due enrollments to one runner. SKIP LOCKED prevents double sends.';

-- The runner's hot path is (org, status, next_run_at). The partial index from
-- the initial schema covers due rows but not the org filter, so a busy tenant
-- would scan every other tenant's due work.
create index if not exists enrollments_org_due_idx
  on enrollments (org_id, next_run_at)
  where status = 'active';
