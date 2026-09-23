-- Carriers bill per segment, not per message.
--
-- LIMITS.segmentsPerDay is a segment budget (about 3,000 for a sole
-- proprietor), but the runtime cap was counting message ROWS against it. Two
-- segment messages therefore sent roughly twice the legal daily volume — the
-- exact silent failure the build-time check (fitsDailyCeiling) exists to stop.
-- Storing the count at send time keeps the two layers measuring one thing.

alter table messages
  add column segments int not null default 1 check (segments >= 1);

comment on column messages.segments is
  'GSM-7/UCS-2 segment count at send time. Summed against the daily carrier cap.';

-- Summing in the database rather than pulling rows: the cap is checked before
-- every single send, so this must stay one indexed aggregate.
--
-- SECURITY INVOKER on purpose. For a JWT-scoped caller RLS still applies; the
-- explicit p_org filter is what scopes the service-role worker path.
create or replace function public.sms_segments_since(p_org uuid, p_since timestamptz)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(m.segments), 0)::bigint
  from public.messages m
  where m.org_id = p_org
    and m.channel = 'sms'
    and m.direction = 'out'
    -- Refusals never reach a carrier, so they never consume quota.
    and m.status in ('sent', 'sending', 'simulated')
    and m.created_at >= p_since;
$$;

comment on function public.sms_segments_since is
  'Billable SMS segments an org has sent since a point in time. Read by the send gate.';

-- Supports both the daily sum and the per-second pacing backstop.
create index messages_org_sms_out_created_idx
  on messages (org_id, created_at desc)
  where channel = 'sms' and direction = 'out';
