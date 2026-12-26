-- Pausing a follow-up.
--
-- An agent could see a follow-up running and had no way to stop it. `active`
-- is not that switch: it is false when a newer build has replaced the
-- sequence, and the people in it are meant to finish. So a pause is its own
-- column, and the claim that hands out due work passes over a paused one.
--
-- Everyone stays where they are. When it is resumed, their next message is
-- due as it was, so they carry on from the same step.

alter table sequences add column paused_at timestamptz;

comment on column sequences.paused_at is
  'Set while the agent has paused it: nobody in it is sent anything. Not the same as active, which is false once a rebuild replaced it.';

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
        and not exists (
          select 1
            from public.sequences s
           where s.id = inner_e.sequence_id
             and s.paused_at is not null
        )
      order by inner_e.next_run_at
        for update skip locked
      limit p_limit
   )
  returning e.*;
end
$$;
