import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The spend caps, and whether they actually bind.
 *
 * They did not, and the hole was the shape that costs money quietly. The caps
 * were checked once, on the way into runAgent, and the loop underneath then
 * made up to twelve API calls without looking again. A run starting at $9.99
 * of a $10 day was waved through and could spend anything it liked, because
 * nothing asked a second time.
 *
 * "Nobody would write a twelve-turn runaway on purpose" is true and beside the
 * point. A tool that keeps erroring, a model that keeps retrying it, and the
 * most expensive route in the table is not a design — it is a Tuesday.
 *
 * So these tests drive the loop against a stubbed API and assert where it
 * stops. Every one of them fails against the old code.
 */

const stub = vi.hoisted(() => ({
  calls: 0,
  /** Output tokens each call claims to have produced. Drives the cost. */
  outputTokens: 0,
  /** Whether each reply asks for a tool, which is what keeps the loop going. */
  keepGoing: true,
}));

vi.mock('@anthropic-ai/sdk', () => {
  class FakeAnthropic {
    messages = {
      create: async () => {
        stub.calls++;
        return {
          usage: {
            input_tokens: 10,
            output_tokens: stub.outputTokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: stub.keepGoing
            ? [
                { type: 'text', text: `turn ${stub.calls}` },
                { type: 'tool_use', id: `t${stub.calls}`, name: 'noop', input: {} },
              ]
            : [{ type: 'text', text: 'done' }],
        };
      },
    };
  }
  return { default: FakeAnthropic };
});

// Static, not a dynamic import: vi.mock is hoisted above the imports, so the
// stub is already in place by the time this binds. A top-level await here
// typechecks as CommonJS and fails the build.
import { runAgent } from '../packages/agents/src/run.js';

/** Spend already on the clock today, as the two cap queries would report it. */
function stubDb(spentAll: number, spentOrg: number) {
  return {
    orgId: '11111111-1111-4111-8111-111111111111',
    async rpcAcrossOrgs() {
      return spentAll;
    },
    async rpcForOrg() {
      return spentOrg;
    },
    async insert() {
      return { id: 'run1' };
    },
    async update() {},
  } as never;
}

const noopTool = {
  name: 'noop',
  description: 'does nothing',
  input_schema: { type: 'object', properties: {} } as never,
  async run() {
    return { ok: true };
  },
};

const run = (db: never, maxTurns = 12) =>
  runAgent({
    db,
    task: 'coach.converse',
    agent: 'test',
    system: 'test',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [noopTool],
    maxTurns,
  });

const env = { ...process.env };
beforeEach(() => {
  stub.calls = 0;
  stub.keepGoing = true;
  // Haiku output is $5/M, so 150,000 output tokens is $0.75 a call. Two calls
  // pass $1. Large on purpose: the point is a runaway, not a typical turn.
  stub.outputTokens = 150_000;
  // The arithmetic above is Haiku's; pinned, so moving the coach to another
  // model does not change what these tests measure.
  process.env.MODEL_COACH_CONVERSE = 'claude-haiku-4-5';
  process.env.ANTHROPIC_API_KEY = 'test-key-not-used';
  delete process.env.DAILY_USD_CAP;
  delete process.env.ORG_DAILY_USD_CAP;
  delete process.env.RUN_USD_CAP;
});
afterEach(() => {
  process.env = { ...env };
});

describe('a single run cannot spend without limit', () => {
  it('stops once the run has spent its own ceiling', async () => {
    process.env.RUN_USD_CAP = '1';
    const result = await run(stubDb(0, 0));

    // $0.75 after one call, $1.50 after two. It stops at two rather than
    // running the twelve turns it was given.
    expect(stub.calls).toBe(2);
    expect(result.costUsd).toBeGreaterThan(1);
  });

  it('has a ceiling even when nothing is configured', async () => {
    // Unset used to mean unlimited, which is the wrong default for the machine
    // where somebody is experimenting at 1am.
    const result = await run(stubDb(0, 0));
    expect(stub.calls).toBe(2);
    expect(result.costUsd).toBeLessThan(2);
  });

  it('keeps the answer it already paid for', async () => {
    // Throwing here would lose the money AND the reply. Same judgement the
    // turn limit makes: a truncated answer beats no answer and the same bill.
    process.env.RUN_USD_CAP = '1';
    const result = await run(stubDb(0, 0));
    expect(result.text).toContain('turn 2');
  });
});

describe('the remaining daily budget binds too', () => {
  it('stops inside the loop when the day is nearly spent', async () => {
    // $9.90 of a $10 day leaves ten cents. One call at $0.75 passes it, so the
    // run stops after one — where the old code would have run twelve.
    process.env.DAILY_USD_CAP = '10';
    await run(stubDb(9.9, 0));
    expect(stub.calls).toBe(1);
  });

  it('still refuses outright when the cap is already gone', async () => {
    process.env.DAILY_USD_CAP = '10';
    await expect(run(stubDb(10, 0))).rejects.toThrow(/Daily spend cap reached/);
    expect(stub.calls).toBe(0);
  });

  it('takes the tightest of the three, not the friendliest', async () => {
    // Deployment has room, the org does not. The org's headroom is what counts.
    process.env.DAILY_USD_CAP = '100';
    process.env.ORG_DAILY_USD_CAP = '2';
    process.env.RUN_USD_CAP = '50';
    await run(stubDb(0, 1.9));
    expect(stub.calls).toBe(1);
  });
});

describe('an ordinary run is untouched', () => {
  it('runs to its natural end well under the cap', async () => {
    // The guard must not be so tight that real work trips it. A real Coach
    // turn is a few thousand output tokens, not a hundred and fifty thousand.
    stub.outputTokens = 2_000;
    stub.keepGoing = false;
    process.env.RUN_USD_CAP = '1';

    const result = await run(stubDb(0, 0));
    expect(stub.calls).toBe(1);
    expect(result.text).toBe('done');
    expect(result.costUsd).toBeLessThan(0.02);
  });
});

describe('a mistyped cap does not switch the cap off', () => {
  it('falls back to the default rather than to unlimited', async () => {
    // What a Vercel edit box actually held for a moment: 'a10'. Number('a10')
    // is NaN, NaN > 0 is false, and that used to mean no ceiling at all.
    process.env.RUN_USD_CAP = 'a10';
    const result = await run(stubDb(0, 0));
    // The $1 default applies: two calls at $0.75, not twelve.
    expect(stub.calls).toBe(2);
    expect(result.costUsd).toBeLessThan(2);
  });
});
