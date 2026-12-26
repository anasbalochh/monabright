import { afterEach, describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';
import { everyOrg } from '../packages/web/server/runner-endpoint.js';

/**
 * The scheduled jobs.
 *
 * Three things run this product when nobody is looking: the sequence runner,
 * the date sweep and the appointment sweep. A hosted scheduler fires a URL and
 * cannot pass an org id, so these run every org from one call — and that makes
 * two failure modes worth pinning, because both are invisible when they happen.
 *
 *   One org throws and the other thirty-nine never run. Looks like a quiet
 *   week, not like an outage.
 *
 *   The run overruns and the platform kills the function mid-write, with no
 *   record of how far it got. Looks like a slow deployment.
 *
 * And the door itself: these are GET requests, because that is what Vercel
 * Cron sends, and a GET that sends text messages to everybody had better be
 * behind a secret.
 */

const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
  const reply = await handle(method, path, null, headers);
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

const ORIGINAL = { cron: process.env.CRON_SECRET, internal: process.env.INTERNAL_SECRET };

afterEach(() => {
  if (ORIGINAL.cron === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL.cron;
  if (ORIGINAL.internal === undefined) delete process.env.INTERNAL_SECRET;
  else process.env.INTERNAL_SECRET = ORIGINAL.internal;
});

describe('the cron endpoints are behind a secret', () => {
  it('refuses when no secret is configured at all, rather than running', async () => {
    // The dangerous default. A deployment that forgot to set the variables
    // must not expose a URL that texts every contact in every org.
    delete process.env.CRON_SECRET;
    delete process.env.INTERNAL_SECRET;
    expect((await call('GET', '/api/internal/cron/sequences')).status).toBe(401);
  });

  it('refuses a wrong bearer token', async () => {
    process.env.CRON_SECRET = 'the-real-one';
    const reply = await call('GET', '/api/internal/cron/sequences', {
      authorization: 'Bearer not-the-real-one',
    });
    expect(reply.status).toBe(401);
  });

  it('accepts the bearer token the platform attaches', async () => {
    process.env.CRON_SECRET = 'the-real-one';
    const reply = await call('GET', '/api/internal/cron/sequences', {
      authorization: 'Bearer the-real-one',
    });
    // 200 with ok:false — the secret was right, and live mode is not
    // configured in this suite, which is a different thing from unauthorised.
    expect(reply.status).toBe(200);
    expect((reply.body as { ok: boolean }).ok).toBe(false);
  });

  it('and the internal secret too, so the same URL can be poked by hand', async () => {
    delete process.env.CRON_SECRET;
    process.env.INTERNAL_SECRET = 'by-hand';
    const reply = await call('GET', '/api/internal/cron/triggers', {
      'x-internal-secret': 'by-hand',
    });
    expect(reply.status).toBe(200);
  });

  it('all three jobs have a door', async () => {
    process.env.CRON_SECRET = 'x';
    for (const job of ['sequences', 'triggers', 'appointments']) {
      const reply = await call('GET', `/api/internal/cron/${job}`, { authorization: 'Bearer x' });
      expect(reply.status, job).toBe(200);
    }
  });

  it('and a job nobody has heard of is not one of them', async () => {
    process.env.CRON_SECRET = 'x';
    const reply = await handle('GET', '/api/internal/cron/everything', null, {
      authorization: 'Bearer x',
    });
    expect(reply).toBeNull();
  });
});

describe('running every org from one call', () => {
  const orgs = ['org-1', 'org-2', 'org-3'];

  it('runs all of them and adds up what they did', async () => {
    const summary = await everyOrg('sequences', {
      list: async () => orgs,
      run: async () => ({ ok: true, sent: 2, refused: 1 }),
    });

    expect(summary.ran).toBe(3);
    expect(summary.ok).toBe(true);
    expect(summary.totals.sent).toBe(6);
    expect(summary.totals.refused).toBe(3);
  });

  it('one org failing does not silence the rest', async () => {
    const partly = await everyOrg('sequences', {
      list: async () => ['org-a', 'org-b'],
      run: async (_job, orgId) => ({ sent: 1, failed: orgId === 'org-a' ? 2 : 0 }),
    });
    // Both ran and both sent; the two people who could not be handled show.
    expect(partly).toMatchObject({ ok: false, ran: 2, failed: [], totals: { sent: 2, failed: 2 } });

    const summary = await everyOrg('appointments', {
      list: async () => orgs,
      run: async (_job, orgId) => {
        if (orgId === 'org-2') throw new Error('that org has a broken row');
        return { sent: 1 };
      },
    });

    expect(summary.ran).toBe(2);
    expect(summary.totals.sent).toBe(2);
    // Named, so a broken tenant is something somebody can look at rather than
    // a number that quietly stopped moving.
    expect(summary.failed).toEqual([{ orgId: 'org-2', error: 'that org has a broken row' }]);
    expect(summary.ok).toBe(false);
  });

  it('stops before its time is up, and says how many it did not reach', async () => {
    // A clock that jumps twenty seconds per look, against a thirty-second
    // budget: the third org is past the line.
    let ticks = 0;
    const summary = await everyOrg('triggers', {
      budgetMs: 30_000,
      now: () => 1_000_000 + ticks++ * 20_000,
      list: async () => orgs,
      run: async () => ({ enrolled: 1 }),
    });

    expect(summary.ran).toBeLessThan(3);
    expect(summary.skipped).toBe(orgs.length - summary.ran);
    // The point of stopping: the work that did happen is recorded, rather than
    // being killed mid-write by the platform with nothing written down.
    expect(summary.totals.enrolled).toBe(summary.ran);
  });

  it('a run that cannot reach everyone does not leave out the same ones every time', async () => {
    // Room for one of the three each run. It used to start at the top of the
    // list every minute, so past the limit the newest agents' follow-ups would
    // never have run at all.
    const reached = new Set<string>();
    for (let i = 0; i < 200; i++) {
      let ticks = 0;
      await everyOrg('sequences', {
        budgetMs: 30_000,
        now: () => 1_000_000 + ticks++ * 20_000,
        list: async () => orgs,
        run: async (_job, orgId) => {
          reached.add(orgId);
          return {};
        },
      });
    }
    expect([...reached].sort()).toEqual(orgs);
  });

  it('a deployment with no orgs yet is not a failure', async () => {
    const summary = await everyOrg('sequences', { list: async () => [], run: async () => ({}) });
    expect(summary).toEqual({ ok: true, ran: 0, skipped: 0, failed: [], totals: {} });
  });
});
