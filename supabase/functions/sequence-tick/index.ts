import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'jsr:@supabase/supabase-js@2';

/**
 * The sequence scheduler.
 *
 * This function decides WHEN the runner should wake up. It deliberately does
 * NOT send anything.
 *
 * Every outbound message in this product passes through one function —
 * sendSms() in packages/messaging — which checks campaign approval, consent,
 * STOP replies, quiet hours and the carrier caps before anything leaves.
 * Re-implementing any of that here would mean two places to get A2P
 * compliance right, in two languages, and only one of them would stay right.
 *
 * So the split is: Postgres knows which tenants have work due, this function
 * asks it and pokes the app once per tenant, and the app does the sending
 * behind the gate it already has.
 *
 * Auth: two layers, and they answer different questions.
 *
 * verify_jwt is ON, so the caller must present the anon key — the scheduler
 * sends it, and nothing else can make this run. It was off originally, on the
 * reasoning that a scheduler is not a signed-in user and the function trusts
 * its caller for nothing anyway. Both halves of that are true, and it still
 * meant anyone on the internet could start a tick for every tenant at once.
 * The scheduler can send a header; that is cheaper than the argument.
 *
 * Then the function authenticates ITSELF to the app with INTERNAL_SECRET,
 * which it reads from its own environment and never from the request. It
 * refuses to run without one rather than calling an app endpoint
 * unauthenticated.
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

  // Which tenants actually have something due. Asking first keeps a quiet
  // minute cheap: no tenants due, no calls made.
  const { data, error } = await db
    .from('enrollments')
    .select('org_id')
    .eq('status', 'active')
    .lte('next_run_at', new Date().toISOString())
    .limit(1000);

  if (error) return json(500, { ok: false, error: error.message });

  const orgIds = [...new Set((data ?? []).map((r: { org_id: string }) => r.org_id))];
  if (orgIds.length === 0) return json(200, { ok: true, orgs: 0, ticked: [] });

  // One call per tenant, because the runner is scoped to one tenant — the
  // database handle it uses cannot reach across orgs, which is the point.
  const base = appUrl.replace(/\/+$/, '');
  const ticked = await Promise.all(
    orgIds.map(async (orgId) => {
      try {
        const res = await fetch(base + '/api/internal/run-sequences', {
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

  return json(200, { ok: true, orgs: orgIds.length, ticked });
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
