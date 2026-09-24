import { describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';

/**
 * The endpoint that says what is actually wrong.
 *
 * /api/health reports whether the environment variables are present. That was
 * enough while the only way to run this was on a laptop with a .env.local
 * somebody had just written; it is not enough for a deployment, because a
 * variable that is present and WRONG looks exactly like one that is right.
 * Health says fine, and the first click returns 500 with the reason in a log
 * nobody has open.
 *
 * So /api/ready tries: it asks the database for something trivial and the
 * model provider for its list of models, and keeps whatever each one said.
 * "API key is invalid" and "fetch failed" send somebody to two different
 * places, and that difference is the entire value of it.
 *
 * This suite has no keys, which is the case worth pinning here: it must
 * report what is missing rather than throw, because an endpoint that 500s
 * when the deployment is broken explains nothing at the moment it is needed.
 */

const call = async (path: string) => {
  const reply = await handle('GET', path, null, {});
  if (!reply) throw new Error(`no route for GET ${path}`);
  return reply;
};

describe('a deployment can be asked whether it works', () => {
  it('answers without keys rather than failing', async () => {
    const reply = await call('/api/ready');
    expect(reply.status).toBe(200);
  });

  it('says it is not ready, and which variables are missing', async () => {
    const body = (await call('/api/ready')).body as {
      ok: boolean;
      missingEnv: string[];
      database: { ok: boolean; detail: string };
      model: { ok: boolean; detail: string };
    };

    expect(body.ok).toBe(false);
    expect(body.missingEnv).toContain('ANTHROPIC_API_KEY');
  });

  it('and does not pretend to have checked things it could not', async () => {
    const body = (await call('/api/ready')).body as {
      database: { ok: boolean; detail: string };
      model: { ok: boolean; detail: string };
    };

    // Not "failed" — not attempted. A check that reports a failure it never
    // ran sends somebody looking for a broken database that is fine.
    expect(body.database.ok).toBe(false);
    expect(body.database.detail).toMatch(/not attempted/i);
    expect(body.model.detail).toMatch(/not attempted/i);
  });

  it('health still answers the question it always answered', async () => {
    // Kept separate on purpose: health is cheap and reaches nothing, so it is
    // the one a load balancer can call every few seconds.
    const reply = await call('/api/health');
    expect(reply.status).toBe(200);
    expect((reply.body as { missingEnv: string[] }).missingEnv).toContain('ANTHROPIC_API_KEY');
  });
});
