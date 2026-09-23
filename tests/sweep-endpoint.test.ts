import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';

/**
 * The date sweep, as an endpoint a scheduler pokes.
 *
 * Two things worth pinning. It is guarded by the same shared secret as the
 * sequence runner, because an open endpoint that starts follow-up for a whole
 * tenant is not something to leave reachable. And it refuses clearly when
 * nothing is configured, rather than returning a cheerful 200 to a cron that
 * will then report success every hour while doing nothing.
 */

const SECRET = 'test-internal-secret';
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.INTERNAL_SECRET;
  process.env.INTERNAL_SECRET = SECRET;
});

afterEach(() => {
  if (previous === undefined) delete process.env.INTERNAL_SECRET;
  else process.env.INTERNAL_SECRET = previous;
});

const post = (headers: Record<string, unknown> = {}) =>
  handle('POST', '/api/internal/sweep-triggers', { orgId: '11111111-1111-4111-8111-111111111111' }, headers);

describe('the sweep endpoint is not open', () => {
  it('refuses without the shared secret', async () => {
    const reply = await post();
    expect(reply?.status).toBe(401);
  });

  it('refuses a wrong secret', async () => {
    const reply = await post({ 'x-internal-secret': 'not-it' });
    expect(reply?.status).toBe(401);
  });

  it('refuses when no secret is configured at all', async () => {
    // Otherwise an unset secret would mean an endpoint anyone can call, which
    // is the worst of the three failure modes because it looks like it works.
    delete process.env.INTERNAL_SECRET;
    const reply = await post({ 'x-internal-secret': '' });
    expect(reply?.status).toBe(401);
  });
});

describe('with the secret, it answers honestly', () => {
  it('says so when live mode is not configured', async () => {
    // The suite runs with the Supabase env blanked, so this is the real
    // unconfigured path rather than a stub of it. A cron calling this needs to
    // hear "not configured", not a 200 that it will report as a healthy run.
    const reply = await post({ 'x-internal-secret': SECRET });
    expect(reply?.status).toBe(200);
    const body = reply?.body as { ok: boolean; skipped?: string };
    expect(body.ok).toBe(false);
    expect(body.skipped).toMatch(/live mode is not configured/i);
  });

  it('refuses a call with no org', async () => {
    const reply = await handle(
      'POST',
      '/api/internal/sweep-triggers',
      {},
      { 'x-internal-secret': SECRET },
    );
    const body = reply?.body as { ok: boolean; skipped?: string };
    expect(body.ok).toBe(false);
    expect(body.skipped).toMatch(/no orgId/i);
  });
});

describe('it is a separate endpoint from the sequence runner', () => {
  it('both exist, and neither answers for the other', async () => {
    // They run on different clocks — minute-by-minute against once-a-day — so
    // folding them into one endpoint would force one of the two cadences to be
    // wrong.
    const run = await handle('POST', '/api/internal/run-sequences', { orgId: 'x' }, { 'x-internal-secret': SECRET });
    const sweep = await post({ 'x-internal-secret': SECRET });
    expect(run?.status).toBe(200);
    expect(sweep?.status).toBe(200);
    expect(run?.body).not.toEqual(sweep?.body);
  });
});
