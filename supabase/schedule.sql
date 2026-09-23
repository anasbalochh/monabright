-- The schedule.
--
-- NOT a migration, and deliberately not in supabase/migrations/. Everything in
-- here is environment-specific — a project URL, a key reference, a deployed
-- app — and a migration that carries those would be applied to the wrong
-- environment by the next `db push` and quietly create a job pointing at
-- somebody else's URL. Run this by hand, once, per environment.
--
-- ---------------------------------------------------------------------------
-- BEFORE THIS WILL DO ANYTHING
-- ---------------------------------------------------------------------------
--
-- 1. The app has to be reachable from the internet.
--
--    This is the one that is easy to miss. The edge functions run in
--    Supabase's cloud and call back into the Node app, because sendSms is the
--    single chokepoint every message passes through and must not be
--    reimplemented in a second runtime. An APP_URL of http://localhost:5173
--    resolves, inside the function's own container, to the function itself.
--
--    So: deploy the app, then set APP_URL to its public URL.
--
-- 2. Both functions need their secrets:
--
--      supabase secrets set APP_URL=https://your-app.example.com
--      supabase secrets set INTERNAL_SECRET=<the same value the app holds>
--
--    Without them each function returns 500 and does nothing, which is the
--    right failure — it refuses rather than calling an app endpoint
--    unauthenticated.
--
-- 3. Both functions deployed:
--
--      supabase functions deploy sequence-tick
--      supabase functions deploy trigger-sweep
--
-- Until all three are true, scheduling these produces a job that runs and
-- fails on every tick, forever — which is worse than no job, because it looks
-- like coverage.
--
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- The anon key, so the scheduler can satisfy verify_jwt on the functions.
--
-- In the vault rather than written into the job body: cron.job is readable,
-- and a key pasted there is a key in a table nobody remembers is there. The
-- anon key is public by design, so this is tidiness more than secrecy — but
-- the same statement is what you would use for a key that is not, and getting
-- into the habit costs nothing.
--
--   select vault.create_secret('<anon key>', 'supabase_anon_key');
--
-- and the project URL, so this file carries no hostname of its own:
--
--   select vault.create_secret('https://<ref>.supabase.co', 'supabase_url');

-- ------------------------------------------------------------ sequence tick
--
-- Every minute. A lead who replied at 09:01 is owed their next step at 09:01,
-- and the whole promise of the follow-up is that nothing sits.
select cron.schedule(
  'sequence-tick',
  '* * * * *',
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url')
               || '/functions/v1/sequence-tick',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'Authorization', 'Bearer ' ||
        (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_anon_key')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);

-- ------------------------------------------------------------ date sweep
--
-- Hourly, and the difference from the tick above is the point. This asks
-- whether anyone's date came round, and a date changes once a day. Running it
-- every minute would be 1,440 passes over the contact book to get the same
-- answer 1,439 times.
--
-- Hourly rather than daily because the day does not turn over at the same
-- moment for everybody: each trigger carries its own business timezone, so
-- midnight arrives at twenty-odd different UTC hours. An org on a half-hour
-- offset fires up to thirty minutes late, which for a date-based follow-up is
-- not a difference anyone can feel.
--
-- A trigger that fires at midnight local is not a problem to solve here
-- either. The first message meets quiet hours, is refused, and the runner
-- brings it back round until 8am.
select cron.schedule(
  'trigger-sweep',
  '7 * * * *', -- seven past, so it does not contend with the minute tick
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url')
               || '/functions/v1/trigger-sweep',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'Authorization', 'Bearer ' ||
        (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_anon_key')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);

-- ---------------------------------------------------------------------------
-- CHECKING IT
-- ---------------------------------------------------------------------------
--
--   select jobid, jobname, schedule, active from cron.job;
--
--   select j.jobname, r.status, r.return_message, r.start_time
--   from cron.job_run_details r
--   join cron.job j using (jobid)
--   order by r.start_time desc
--   limit 20;
--
-- A job whose status is 'succeeded' only means the HTTP call was made. What
-- came back is in net._http_response:
--
--   select id, status_code, content, created
--   from net._http_response
--   order by created desc
--   limit 20;
--
-- A 500 with "APP_URL and INTERNAL_SECRET must be set" is step 2 above. A
-- timeout or a connection error is usually step 1 — the app is not reachable.
--
-- To stop one:
--
--   select cron.unschedule('trigger-sweep');
