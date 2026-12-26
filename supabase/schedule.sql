-- The schedule.
--
-- NOT a migration, and deliberately not in supabase/migrations/. Everything in
-- here is environment-specific — a deployed app's URL and a shared secret —
-- and a migration carrying those would be applied to the wrong environment by
-- the next `db push` and quietly create a job pointing at somebody else's URL.
-- Run this by hand, once, per environment.
--
-- ---------------------------------------------------------------------------
-- WHY THE SCHEDULE LIVES HERE AND NOT WITH THE APP
-- ---------------------------------------------------------------------------
--
-- Vercel's Hobby plan allows two cron jobs and runs each at most once a day.
-- That is not a limitation to work around; it makes the sequence runner
-- pointless — a follow-up owed at 09:01 would go out the next morning, which
-- is the one thing the product exists to prevent.
--
-- pg_cron is already in this database, has no such limit, and costs nothing.
-- So the schedule lives beside the data it is scheduling work for.
--
-- It calls the APP, not the database. Every message leaves through sendSms in
-- packages/messaging, behind campaign approval, consent, STOP, quiet hours and
-- the carrier caps. Re-implementing any of that in SQL would mean two places
-- to get A2P compliance right and only one of them would stay right.
--
-- ---------------------------------------------------------------------------
-- BEFORE THIS WILL DO ANYTHING
-- ---------------------------------------------------------------------------
--
-- 1. The app has to be deployed and reachable from the internet. These jobs
--    run in Supabase's cloud; an APP_URL of http://localhost:5173 resolves,
--    inside the database's own network, to nothing.
--
-- 2. The app must hold the same INTERNAL_SECRET this file stores. Different
--    values give 401 on every tick, forever, which looks like coverage.
--
-- 3. Both secrets in the vault, not written into the job body — cron.job is a
--    readable table, and a secret pasted there is a secret in a table nobody
--    remembers is there:
--
--      select vault.create_secret('https://your-app.vercel.app', 'app_url');
--      select vault.create_secret('<the INTERNAL_SECRET>', 'internal_secret');
--
-- ---------------------------------------------------------------------------

-- If the two create extension lines fail, the SQL editor is running as a role
-- that may not install them, and everything after this is skipped — which is
-- what it looks like when the secrets are in the vault and no job exists.
-- Enable both from Database → Extensions in the dashboard and run this again.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

/**
 * One call per job, not one per tenant.
 *
 * The app's /api/internal/cron/* endpoints run every org themselves, so this
 * file does not need to know which orgs exist — and a deployment with forty
 * clients does not need forty jobs. The app catches a failure per org, counts
 * it, and keeps going, so one broken tenant cannot silence the rest.
 *
 * An earlier version of this called two Supabase edge functions, which
 * enumerated the orgs and poked the app once each. Those still exist in
 * supabase/functions/ for a deployment that would rather schedule that way;
 * this path has one moving part fewer and no deploy step of its own.
 */
create or replace function public.poke_app(job text, seconds int)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'app_url')
               || '/api/internal/cron/' || job,
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-internal-secret',
        (select decrypted_secret from vault.decrypted_secrets where name = 'internal_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := seconds * 1000
  );
$$;

revoke all on function public.poke_app(text, int) from public, anon, authenticated;

comment on function public.poke_app is
  'Calls one of the app''s scheduled jobs with the shared secret. Used by cron only.';

-- ---------------------------------------------------------------------------
-- PROVE IT ANSWERS BEFORE SCHEDULING IT
-- ---------------------------------------------------------------------------
--
-- One call by hand first. A job that runs every minute and fails every minute
-- looks exactly like a job that works, from the schedule alone — so the 200
-- comes first and the schedule second.
--
--   select public.poke_app('sequences', 50);
--
-- then, a moment later (pg_net answers asynchronously):
--
--   select status_code, content::text from net._http_response
--   order by created desc limit 1;
--
-- 200 with {"ok":true,"ran":N,...} means the whole chain works: this database,
-- the deployed app, and every org it ran. 401 means the INTERNAL_SECRET here
-- and the one on the app are not the same value.

-- ------------------------------------------------------------ sequence tick
--
-- Every minute. A lead who replied at 09:01 is owed their next step at 09:01,
-- and the whole promise of the follow-up is that nothing sits.
select cron.schedule('sequence-tick', '* * * * *', $$select public.poke_app('sequences', 50)$$);

-- ------------------------------------------------------ appointment reminders
--
-- Every five minutes. "Two hours before" is a moment that has to be noticed
-- within a few minutes of arriving — an hour late is a reminder about a
-- meeting that has started.
select cron.schedule('appointment-sweep', '*/5 * * * *', $$select public.poke_app('appointments', 50)$$);

-- ---------------------------------------------------------------- date sweep
--
-- Hourly, and the difference from the tick above is the point. This asks
-- whether anyone's date came round, and a date changes once a day. Running it
-- every minute would be 1,440 passes over the contact book to get the same
-- answer 1,439 times.
--
-- Hourly rather than daily because the day does not turn over at the same
-- moment for everybody: each trigger carries its own business timezone, so
-- midnight arrives at twenty-odd different UTC hours.
--
-- A trigger that fires at midnight local is not a problem to solve here
-- either. The first message meets quiet hours, is refused, and the runner
-- brings it back round until 8am.
select cron.schedule('trigger-sweep', '7 * * * *', $$select public.poke_app('triggers', 50)$$);

-- ------------------------------------------------------- carrier registration
--
-- Hourly. Moves each agent's registration on by one step: their own
-- Messaging Service and brand, the campaign once the brand is approved, their
-- own number once the campaign is approved. Carrier review is days to weeks,
-- so nobody waits on the hour. Steps that cost money run only when the app's
-- A2P_SUBMIT is "on"; checking on a submission is free and always runs.
-- Not scheduled while the product is in testing: uncomment when going live.
-- select cron.schedule('registration-step', '23 * * * *', $$select public.poke_app('registrations', 50)$$);

-- ---------------------------------------------------------------------------
-- CHECKING IT
-- ---------------------------------------------------------------------------
--
-- What is scheduled:
--
--   select jobid, jobname, schedule, active from cron.job;
--
-- Whether it is working. This is the one to look at first — a job that runs
-- and fails looks exactly like a job that works, from the schedule alone:
--
--   select j.jobname, r.status, r.return_message, r.start_time
--   from cron.job_run_details r
--   join cron.job j using (jobid)
--   order by r.start_time desc
--   limit 20;
--
-- And what the app actually answered, since a 401 or a 500 is a successful
-- HTTP call as far as cron is concerned:
--
--   select id, status_code, content::text, created
--   from net._http_response
--   order by created desc
--   limit 20;
--
-- Turning one off, or all of them:
--
--   select cron.unschedule('sequence-tick');
