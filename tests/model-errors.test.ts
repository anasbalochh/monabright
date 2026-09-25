import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { ModelUnavailable, classifyModelError } from '../packages/agents/src/errors.js';
import { runAgent } from '../packages/agents/src/run.js';

/**
 * What an owner sees when the model cannot answer.
 *
 * Before this, when the workspace ran out of allowance, the first click on
 * the landing page returned HTTP 500 with this as the message:
 *
 *   400 {"type":"error","error":{"type":"invalid_request_error","message":
 *   "You have reached your specified workspace API usage limits. You will
 *   regain access on 2026-10-01 at 00:00 UTC."},"request_id":"req_..."}
 *
 * The provider's sentence is good. It was just wrapped in three layers of
 * somebody else's format, under a status that says our server broke.
 */

/** Shaped like the SDK's APIError — a status and a message. */
function apiError(status: number, message: string): Error {
  const err = new Error(`${status} ${message}`) as Error & { status: number };
  err.status = status;
  return err;
}

describe('the failures that are not bugs are named', () => {
  it('out of allowance — the one that actually happened — with the date it lifts', () => {
    const known = classifyModelError(
      apiError(
        400,
        '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified workspace API usage limits. You will regain access on 2026-10-01 at 00:00 UTC."}}',
      ),
    );
    expect(known?.reason).toBe('usage_limit');
    expect(known?.userMessage).toMatch(/2026-10-01/);
    // Not a JSON blob, not a status code, not a request id.
    expect(known?.userMessage).not.toMatch(/[{}"]|req_|invalid_request_error/);
  });

  it('a refused key, which somebody has to fix in settings', () => {
    const known = classifyModelError(apiError(401, 'authentication_error: invalid x-api-key'));
    expect(known?.reason).toBe('misconfigured');
  });

  it('too busy, which fixes itself in seconds', () => {
    expect(classifyModelError(apiError(429, 'rate_limit_error'))?.reason).toBe('busy');
    expect(classifyModelError(apiError(529, 'overloaded_error'))?.reason).toBe('busy');
  });

  it('and anything else is left alone, so a real defect is still reported as one', () => {
    // Softening an unrecognised error into "try again later" is how a bug
    // goes unreported for a week.
    expect(classifyModelError(new Error('Cannot read properties of undefined'))).toBeNull();
    expect(classifyModelError(apiError(400, 'messages: roles must alternate'))).toBeNull();
  });

  it('as a 503 — the service is there, it cannot answer right now', () => {
    const known = classifyModelError(apiError(529, 'overloaded'))!;
    expect(known).toBeInstanceOf(ModelUnavailable);
    expect(known.status).toBe(503);
  });
});

describe('a run that hits one of them', () => {
  function stubDb() {
    const runs: Record<string, unknown>[] = [];
    const db = {
      orgId: '11111111-1111-4111-8111-111111111111',
      async insert(_t: string, row: Record<string, unknown>) {
        const saved = { id: `run${runs.length + 1}`, ...row };
        runs.push(saved);
        return saved;
      },
      async update(_t: string, id: string, patch: Record<string, unknown>) {
        const row = runs.find((r) => r.id === id);
        if (row) Object.assign(row, patch);
      },
      async rpcAcrossOrgs() {
      // The deployment-wide cap now applies unless configured otherwise, so
      // every run asks what has been spent today. Nothing, here.
      return 0;
    },
    async rpcForOrg() {
        return 0;
      },
    } as unknown as OrgDb;
    return { db, runs };
  }

  const fail = (err: Error) =>
    ({
      db: undefined as unknown as OrgDb,
      task: 'coach.converse' as const,
      agent: 'coach',
      system: 'you are sage',
      messages: [{ role: 'user' as const, content: 'hello' }],
      create: async () => {
        throw err;
      },
    });

  it('throws the version a person can act on', async () => {
    const { db } = stubDb();
    await expect(
      runAgent({ ...fail(apiError(400, 'You have reached your specified workspace API usage limits.')), db }),
    ).rejects.toBeInstanceOf(ModelUnavailable);
  });

  it('and keeps what the provider actually said on the run, for whoever reads the log', async () => {
    const { db, runs } = stubDb();
    await runAgent({ ...fail(apiError(400, 'You have reached your specified workspace API usage limits.')), db }).catch(
      () => {},
    );
    expect(runs[0]!.status).toBe('error');
    expect(String(runs[0]!.error)).toMatch(/usage limits/);
  });

  it('an error it does not recognise comes up as itself', async () => {
    const { db } = stubDb();
    const original = new Error('something genuinely broken');
    await expect(runAgent({ ...fail(original), db })).rejects.toBe(original);
  });
});

describe('what the screen gets', () => {
  it('our own daily ceiling comes back as a sentence, not as an instruction to the operator', async () => {
    const { failureReply } = await import('../packages/web/server/routes.js');
    const { SpendCapReached } = await import('../packages/agents/src/run.js');

    const reply = failureReply(
      new SpendCapReached('Daily spend cap reached: $10.00 of $10.00. Raise DAILY_USD_CAP or wait.'),
    );
    expect(reply?.status).toBe(503);
    const body = reply?.body as { error: string; reason: string };
    expect(body.reason).toBe('daily_cap');
    expect(body.error).toMatch(/back at midnight/i);
    // The variable name is for whoever runs the deployment, never the client.
    expect(body.error).not.toMatch(/DAILY_USD_CAP|\$10/);
  });

  it('a provider refusal comes back with its own sentence', async () => {
    const { failureReply } = await import('../packages/web/server/routes.js');
    const reply = failureReply(
      classifyModelError(apiError(400, 'You have reached your specified workspace API usage limits.'))!,
    );
    expect(reply?.status).toBe(503);
    expect((reply?.body as { reason: string }).reason).toBe('usage_limit');
  });

  it('and anything else is not dressed up', async () => {
    const { failureReply } = await import('../packages/web/server/routes.js');
    expect(failureReply(new TypeError('x is undefined'))).toBeNull();
  });
});
