import { afterEach, describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { MODELS, modelFor, supportsEffort } from '../packages/agents/src/models.js';
import { runAgent } from '../packages/agents/src/run.js';

/**
 * Which model does which job, and what each one is sent.
 *
 * Routing moved for cost and speed on the owner's instruction: the Builder to
 * Haiku, the diagnosis to Sonnet at low effort. The Builder on Sonnet was
 * measured at 14,775 output tokens, $0.21 and 128 seconds for a single plan —
 * mostly thinking — against a hosting limit of 60 seconds.
 *
 * The risk in that move is not quality, which the catalog validation already
 * guards. It is that Haiku 4.5 rejects `output_config.effort` outright, and
 * the Builder asks for low effort — so a naive switch is a 400 on every build.
 * These cases pin the request shape, which is testable without spending
 * anything.
 */

const ORIGINAL = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL };
});

function stubDb() {
  return {
    orgId: '11111111-1111-4111-8111-111111111111',
    async rpcAcrossOrgs() {
      return 0;
    },
    async rpcForOrg() {
      return 0;
    },
    async insert() {
      return { id: 'run1' };
    },
    async update() {},
  } as unknown as OrgDb;
}

/** Runs one call and hands back exactly what would have been sent. */
async function requestFor(task: 'builder.plan' | 'coach.diagnose' | 'coach.converse') {
  let sent: Record<string, unknown> = {};
  await runAgent({
    db: stubDb(),
    task,
    agent: 'test',
    system: 'test',
    messages: [{ role: 'user', content: 'hello' }],
    effort: 'low',
    create: async (req) => {
      sent = req as unknown as Record<string, unknown>;
      return {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: String((req as { model: string }).model),
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as never;
    },
  });
  return sent;
}

describe('where the work goes', () => {
  it('the Builder runs on Haiku', () => {
    expect(modelFor('builder.plan')).toBe(MODELS.haiku);
  });

  it('the diagnosis runs on Sonnet, not Opus', () => {
    expect(modelFor('coach.diagnose')).toBe(MODELS.sonnet);
  });

  it('the conversation runs on Sonnet: it read as scripted on Haiku', () => {
    expect(modelFor('coach.converse')).toBe(MODELS.sonnet);
  });

  it('and any of it can be moved back without a deploy', () => {
    process.env.MODEL_BUILDER_PLAN = MODELS.sonnet;
    expect(modelFor('builder.plan')).toBe(MODELS.sonnet);
  });
});

describe('each model is sent only what it accepts', () => {
  it('Haiku is never sent an effort level, even when the caller asks for one', async () => {
    // The case that would have made every build a 400.
    const sent = await requestFor('builder.plan');
    expect(sent.model).toBe(MODELS.haiku);
    expect(sent.output_config).toBeUndefined();
    expect(sent.thinking).toBeUndefined();
  });

  it('Sonnet is, because on Sonnet it is what keeps thinking bounded', async () => {
    const sent = await requestFor('coach.diagnose');
    expect(sent.model).toBe(MODELS.sonnet);
    expect(sent.output_config).toEqual({ effort: 'low' });
    expect(sent.thinking).toEqual({ type: 'adaptive' });
  });

  it('and the rule is about the model, so an override is shaped correctly too', async () => {
    process.env.MODEL_BUILDER_PLAN = MODELS.sonnet;
    const sent = await requestFor('builder.plan');
    expect(sent.output_config).toEqual({ effort: 'low' });
  });

  it('supportsEffort knows which is which', () => {
    expect(supportsEffort(MODELS.haiku)).toBe(false);
    expect(supportsEffort(MODELS.sonnet)).toBe(true);
    expect(supportsEffort(MODELS.opus)).toBe(true);
  });
});
