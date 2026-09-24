import { describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';

/**
 * The meeting routes.
 *
 * What is pinned here is the part that has no database behind it: that the
 * four routes exist, and that every one of them refuses a demo session before
 * it touches anything. An appointment is rows in Postgres and the reminders
 * counting backwards from it are more rows; demo mode has no database, so a
 * booking screen there would forget everything when the session expired —
 * which is exactly the lie the board used to tell before it read from the DB.
 *
 * What the routes do once they are allowed through is proved against real
 * Supabase in evals/executor-live.mts, where a booking, a reschedule and a
 * no-show are put through with their reminders checked at each step.
 */

const call = async (method: string, path: string, body?: unknown) => {
  const reply = await handle(method, path, body ?? null, {});
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

async function demoSession(): Promise<string> {
  const started = (await call('POST', '/api/sessions', { mode: 'demo' })).body as { id: string };
  return started.id;
}

describe('the meeting routes are there and are guarded', () => {
  it('the diary cannot be read without a database behind it', async () => {
    const id = await demoSession();
    const reply = await call('GET', `/api/sessions/${id}/appointments`);
    expect(reply.status).toBe(409);
    expect((reply.body as { error: string }).error).toMatch(/live mode/i);
  });

  it('and nothing can be booked into one', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/appointments`, {
      leadId: 'whatever',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(reply.status).toBe(409);
  });

  it('nor moved', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/reschedule`, {
      appointmentId: 'whatever',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(reply.status).toBe(409);
  });

  it('nor marked', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/mark`, {
      appointmentId: 'whatever',
      status: 'showed',
    });
    expect(reply.status).toBe(409);
  });

  it('a session that has expired is said to have expired, not refused as demo', async () => {
    const reply = await call('GET', '/api/sessions/00000000-0000-4000-8000-000000000000/appointments');
    expect(reply.status).toBe(404);
  });
});
