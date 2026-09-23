-- Spend, readable before it is spent.
--
-- The client's requirement is explicit: "control the credits in a way that we
-- don't end up losing much." That cannot be done from a dashboard read after
-- the fact — it has to be a number the code can check before it makes a call.
--
-- Summed in the database for the same reason the SMS segment cap is: this runs
-- before every model call, so it must be one indexed aggregate, not a page of
-- rows pulled back and added up in Node.

create or replace function public.agent_spend_since(p_org uuid, p_since timestamptz)
returns numeric
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(r.cost_usd), 0)::numeric
  from public.agent_runs r
  where r.org_id = p_org
    and r.created_at >= p_since;
$$;

comment on function public.agent_spend_since is
  'What an org has spent on model calls since a point in time. Read by the spend cap.';

-- Supports the cap query, which is (org, created_at) on every call.
create index if not exists agent_runs_org_created_idx
  on agent_runs (org_id, created_at desc);

-- Cache writes bill at 1.25x (5-minute TTL) and were not being recorded at all,
-- so every cost figure this project has produced so far is an undercount.
alter table agent_runs
  add column if not exists cache_write_tokens int not null default 0;

comment on column agent_runs.cache_write_tokens is
  'Tokens written to the prompt cache. Billed at 1.25x input, unlike cache reads at 0.1x.';
