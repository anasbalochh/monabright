import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { runAgent } from '../packages/agents/src/run.js';

/**
 * A model that ran out of room.
 *
 * This is here because of what it looked like in production. The Builder's
 * plan was cut off at exactly 4,096 output tokens, so the submit_plan call it
 * was in the middle of writing never arrived. Nothing threw. The run recorded
 * "ok" with a cost against it, and the owner was told "the builder did not
 * submit a valid plan" — true, and no use to anybody. It took reading
 * agent_runs and seeing output_tokens sitting exactly on the ceiling, twice,
 * to work out what had happened.
 *
 * A response that stops at max_tokens is not a failure the API reports as one.
 * It is an ordinary response that happens to end early, so it has to be
 * noticed deliberately.
 */

interface Row {
  [key: string]: unknown;
}

function stubDb() {
  const runs: Row[] = [];
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async insert(_table: string, row: Row) {
      const saved = { id: `run${runs.length + 1}`, ...row };
      runs.push(saved);
      return saved;
    },
    async update(_table: string, id: string, patch: Row) {
      const row = runs.find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    async rpcAcrossOrgs() {
      // The deployment-wide cap now applies unless configured otherwise, so
      // every run asks what has been spent today. Nothing, here.
      return 0;
    },
    async rpcForOrg() {
      // Nothing spent today, so the cap never interferes with these cases.
      return 0;
    },
  } as unknown as OrgDb;
  return { db, runs };
}

/**
 * A response, shaped the way the API shapes one.
 *
 * Built as a plain object rather than typed from the SDK: only packages/agents
 * may import it, and that boundary is enforced by eslint for a reason worth
 * keeping — every model call becomes a cost-attributed agent_runs row. A test
 * does not need the type to make the shape.
 */
const reply = (stop: string, text: string) =>
  ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5',
    content: [{ type: 'text', text }],
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 4096, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }) as never;

const run = (res: never, db: OrgDb) =>
  runAgent({
    db,
    task: 'builder.plan',
    agent: 'builder',
    system: 'you are a builder',
    maxTokens: 4096,
    messages: [{ role: 'user', content: 'build something' }],
    create: async () => res,
  });

describe('a response that ran out of room says so', () => {
  it('reports it on the result', async () => {
    const { db } = stubDb();
    const result = await run(reply('max_tokens', 'I was in the middle of'), db);
    expect(result.truncated).toBe(true);
  });

  it('and on the run, where the cost is recorded', async () => {
    // So the answer is in the same row as the money it spent, rather than
    // having to be inferred from output_tokens sitting on the ceiling.
    const { db, runs } = stubDb();
    await run(reply('max_tokens', 'cut off here'), db);
    expect(String(runs[0]!.error)).toMatch(/max_tokens/);
  });

  it('an ordinary answer is not reported as cut off', async () => {
    const { db, runs } = stubDb();
    const result = await run(reply('end_turn', 'All done.'), db);
    expect(result.truncated).toBe(false);
    expect(runs[0]!.error ?? null).toBeNull();
  });

  it('and the text still comes back either way', async () => {
    // Whatever was written before it stopped is kept. The money is spent; the
    // half-answer is the only thing left to show for it.
    const { db } = stubDb();
    const result = await run(reply('max_tokens', 'half a sentence'), db);
    expect(result.text).toBe('half a sentence');
  });
});
