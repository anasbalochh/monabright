-- The daily carrier cap counts SEGMENTS, not messages.
--
-- This regression exists because the send gate originally compared a COUNT(*)
-- of message rows against a segment budget. Every message under 160 GSM-7
-- characters made that look correct; two-segment messages sent roughly twice
-- the legal daily volume, silently. The assertion below is deliberately
-- written so that the old implementation fails it.
--
-- Run with:  supabase test db

begin;

create extension if not exists pgtap with schema extensions;
select plan(5);

set local role postgres;

insert into orgs (id, name) values
  ('11111111-1111-4111-8111-111111111111', 'Org A'),
  ('22222222-2222-4222-8222-222222222222', 'Org B');

insert into contacts (id, org_id, first_name) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Alice'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222', 'Bob');

-- Ten dispatched two-segment messages: ten rows, twenty billable segments.
insert into messages (org_id, contact_id, channel, direction, body, status, segments)
select '11111111-1111-4111-8111-111111111111',
       'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       'sms', 'out', 'x', 'sent', 2
from generate_series(1, 10);

-- Rows that must never consume quota.
insert into messages (org_id, contact_id, channel, direction, body, status, segments) values
  -- a refusal never reached a carrier
  ('11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','sms','out','r','refused',5),
  -- inbound is the contact's traffic, not ours
  ('11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','sms','in','i','received',5),
  -- email is not subject to the SMS cap
  ('11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','email','out','e','sent',5),
  -- and another tenant's traffic is not ours at all
  ('22222222-2222-4222-8222-222222222222','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','sms','out','o','sent',99);

select is(
  sms_segments_since('11111111-1111-4111-8111-111111111111', date_trunc('day', now())),
  20::bigint,
  'bills 10 two-segment messages as 20 segments, not 10 rows'
);

select is(
  (select count(*) from messages
    where org_id = '11111111-1111-4111-8111-111111111111'
      and channel = 'sms' and direction = 'out'
      and status in ('sent','sending','simulated')),
  10::bigint,
  'the row count really is 10 — so row-counting would have allowed 2x the cap'
);

select is(
  sms_segments_since('22222222-2222-4222-8222-222222222222', date_trunc('day', now())),
  99::bigint,
  'one org''s total never includes another org''s traffic'
);

select is(
  sms_segments_since('11111111-1111-4111-8111-111111111111', now() + interval '1 hour'),
  0::bigint,
  'the since-window is respected'
);

-- A sole proprietor is capped at 3,000 segments a day. Prove the gate is
-- reached by segment volume rather than message volume.
select ok(
  sms_segments_since('11111111-1111-4111-8111-111111111111', date_trunc('day', now()))
    > (select count(*) from messages
        where org_id = '11111111-1111-4111-8111-111111111111'
          and channel = 'sms' and direction = 'out'
          and status in ('sent','sending','simulated')),
  'segment total exceeds row total whenever messages are multi-segment'
);

select * from finish();
rollback;
