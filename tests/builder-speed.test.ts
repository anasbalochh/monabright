import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { catalog } from '../packages/blocks/src/index.js';
import { runAgent } from '../packages/agents/src/run.js';

/**
 * The Builder has to finish inside the host's 60 seconds.
 *
 * Measured on Haiku before this: four submit_plan calls for one plan, 46
 * seconds. Three were refused for guessed field names — the catalog in the
 * prompt listed each action's id and description and nothing about its input —
 * and the fourth came after the plan had already been accepted.
 */

function stubDb() {
  const runs: Record<string, unknown>[] = [];
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async rpcAcrossOrgs() {
      return 0;
    },
    async rpcForOrg() {
      return 0;
    },
    async insert(_t: string, row: Record<string, unknown>) {
      const saved = { id: `run${runs.length + 1}`, ...row };
      runs.push(saved);
      return saved;
    },
    async update(_t: string, id: string, patch: Record<string, unknown>) {
      const row = runs.find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
  } as unknown as OrgDb;
  return { db, runs };
}

/** A model that submits on every turn, forever, unless something stops it. */
function alwaysSubmits(calls: { n: number }) {
  return async (req: { model: string }) => {
    calls.n++;
    return {
      id: `msg${calls.n}`,
      type: 'message',
      role: 'assistant',
      model: req.model,
      content: [{ type: 'tool_use', id: `call${calls.n}`, name: 'submit_plan', input: { n: calls.n } }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as never;
  };
}

describe('the run ends when the result it was for arrives', () => {
  const base = (db: OrgDb, calls: { n: number }, acceptOn: number) => ({
    db,
    task: 'builder.plan' as const,
    agent: 'builder',
    system: 'test',
    maxTurns: 4,
    messages: [{ role: 'user' as const, content: 'plan' }],
    create: alwaysSubmits(calls) as never,
    tools: [
      {
        name: 'submit_plan',
        description: 'x',
        input_schema: { type: 'object' as const },
        async run(input: unknown) {
          return { accepted: (input as { n: number }).n >= acceptOn };
        },
      },
    ],
  });

  it('accepted on the first call: one model call, not another to repeat it', async () => {
    const { db, runs } = stubDb();
    const calls = { n: 0 };
    await runAgent({
      ...base(db, calls, 1),
      stopWhen: (tool, result) => tool === 'submit_plan' && (result as { accepted: boolean }).accepted,
    });
    expect(calls.n).toBe(1);
    // Recorded as a finished run, not left 'running'.
    expect(runs[0]!.status).toBe('ok');
  });

  it('a refusal still goes back to the model to correct', async () => {
    const { db } = stubDb();
    const calls = { n: 0 };
    await runAgent({
      ...base(db, calls, 2),
      stopWhen: (tool, result) => tool === 'submit_plan' && (result as { accepted: boolean }).accepted,
    });
    expect(calls.n).toBe(2);
  });

  it('without it the loop goes on — which is what the Builder used to pay for', async () => {
    const { db } = stubDb();
    const calls = { n: 0 };
    await runAgent(base(db, calls, 1));
    expect(calls.n).toBe(4);
  });
});

describe('the Builder is told what each action takes', () => {
  it('every action in the catalog appears with its input schema', async () => {
    const { builderSystemPrompt } = await import('../packages/agents/src/builder.js');
    const prompt = builderSystemPrompt();
    for (const action of catalog.all()) {
      const line = prompt.split('\n').findIndex((l) => l.startsWith(`- ${action.id}:`));
      expect(line, action.id).toBeGreaterThanOrEqual(0);
      expect(prompt.split('\n')[line + 1], action.id).toMatch(/^ {2}input: \{/);
    }
  });

  it('including the fields that were guessed wrong in production', async () => {
    const { builderSystemPrompt } = await import('../packages/agents/src/builder.js');
    const prompt = builderSystemPrompt();
    const inputOf = (id: string) => {
      const lines = prompt.split('\n');
      return lines[lines.findIndex((l) => l.startsWith(`- ${id}:`)) + 1]!;
    };
    // Refused because the Builder did not know these existed.
    expect(inputOf('consent.enable')).toMatch(/marketingText/);
    expect(inputOf('consent.enable')).toMatch(/transactionalText/);
    // Refused because 'birthday' is a trigger kind, not a field kind.
    expect(inputOf('field.define')).toMatch(/"date"/);
    expect(inputOf('trigger.create')).toMatch(/"name"/);
  });

  it('and the cap on plan length is stated, not discovered', async () => {
    const { builderSystemPrompt } = await import('../packages/agents/src/builder.js');
    expect(builderSystemPrompt()).toMatch(/At most 20 actions/);
  });
});
