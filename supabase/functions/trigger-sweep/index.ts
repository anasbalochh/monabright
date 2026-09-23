import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';

/**
 * The date sweep scheduler.
 *
 * Sibling of sequence-tick, and the same division of labour: Postgres knows
 * which tenants could have work, this function pokes the app once per tenant,
 * and the app does the work behind the chokepoints it already has. Nothing is
 * sent from here, and firing a trigger only ever produces an enrolment — what
 * that enrolment leads to still leaves through sendSms.
 *
 * Why this is not folded into sequence-tick: the two want different clocks.
 *
 *   sequence-tick   every minute. A lead owed their next step at 09:01 should
 *                   get it at 09:01.
 *   trigger-sweep   hourly. It asks whether anyone's date came round, and a
 *                   date changes once a day. Running it every minute would be
 *                   1,440 passes over the contact book to get the same answer
 *                   1,439 times.
 *
 * Hourly rather than daily because the day does not turn over at the same
 * moment for everybody: each trigger carries its own business timezone, so
 * midnight arrives at twenty-odd different UTC hours. An org on a half-hour
 * offset fires up to thirty minutes late, which for a date-based follow-up is
 * not a difference anyone can feel.
 *
 * And a trigger that fires at midnight local is not a problem worth solving
 * here. The first message meets quiet hours, is refused, and the runner brings
 * it back round until 8am — machinery that already exists and is already
 * tested.
 *
 * Auth: the scheduler passes the anon key, so verify_jwt stays on. The
 * function then authenticates ITSELF to the app with INTERNAL_SECRET, and
 * refuses to run without one rather than calling an app endpoint
 * unauthenticated.
 *
 * Note the difference from sequence-tick, which was deployed with verify_jwt
 * off. Both are safe in the sense that neither trusts its caller for anything
 * — each reads its own credentials from its own environment — but off means
 * anyone on the internet can make it run. There is no reason for that here
 * when the scheduler can just as easily send a header, and sequence-tick is
 * worth aligning.
 */

Deno.serve(async (_req: Request) => {
  const appUrl = Deno.env.get('APP_URL');
  const secret = Deno.env.get('INTERNAL_SECRET');

  if (!appUrl || !secret) {
    return json(500, {
      ok: false,
      error: 'APP_URL and INTERNAL_SECRET must be set on this function.',
      hint: 'supabase secrets set APP_URL=https://... INTERNAL_SECRET=...',
    });
  }

  const db = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  );

  // Which tenants have anything that could fire. Unlike an enrollment, a
  // trigger carries no "due at" — whether today is the day is a question only
  // contacts_due_for_trigger() can answer, and that runs per org inside the
  // app. So the filter here is the cheap one: has this org any live trigger at
  // all. An org with none costs nothing.
  const { data, error } = await db
    .from('triggers')
    .select('org_id')
    .eq('active', true)
    .limit(1000);

  if (error) return json(500, { ok: false, error: error.message });

  const orgIds = [...new Set((data ?? []).map((r: { org_id: string }) => r.org_id))];
  if (orgIds.length === 0) return json(200, { ok: true, orgs: 0, swept: [] });

  // One call per tenant, because the sweep is scoped to one tenant — the
  // database handle it uses cannot reach across orgs, which is the point.
  const base = appUrl.replace(/\/+$/, '');
  const swept = await Promise.all(
    orgIds.map(async (orgId) => {
      try {
        const res = await fetch(base + '/api/internal/sweep-triggers', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-secret': secret },
          body: JSON.stringify({ orgId }),
        });
        return { orgId, status: res.status, result: await res.json().catch(() => null) };
      } catch (e) {
        // One unreachable tenant must not abort the others.
        return { orgId, status: 0, error: String(e) };
      }
    }),
  );

  return json(200, { ok: true, orgs: orgIds.length, swept });
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
