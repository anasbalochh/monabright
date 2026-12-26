import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A turn's memory, saved alongside her voice rather than before it.
 *
 * The turn route lets the save run while the voice is made, and must still
 * wait for it before the request ends: a serverless host may stop the moment
 * the reply is sent. Every other caller of liveTurn saves first, as before.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
let finishSave: () => void = () => {};
let saved = false;
let failSave = false;

vi.mock('../packages/db/src/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/db/src/index.js')>();
  const db = {
    orgId: ORG_ID,
    selectOne: async () => ({ id: ORG_ID }),
    insert: async (_t: string, row: Record<string, unknown>) => row,
  };
  return { ...real, withOrg: async (_o: string, fn: (d: typeof db) => unknown) => fn(db) };
});

vi.mock('../packages/agents/src/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/agents/src/index.js')>();
  return { ...real, runCoachTurn: async () => ({ text: 'Hello again.', runId: 'run-1' }) };
});

vi.mock('../packages/web/server/profile.js', () => ({
  coachAccount: async () => ({ profile: {}, earlier: [], handoffs: [], save: async () => {} }),
  remember: () =>
    failSave
      ? Promise.reject(new Error('database down'))
      : new Promise<void>((done) => {
      finishSave = () => {
        saved = true;
        done();
      };
    }),
}));

const { liveTurn } = await import('../packages/web/server/coach-live.js');
const { DiagnosisDraft } = await import('../packages/agents/src/index.js');

const session = () =>
  ({
    id: 's1',
    orgId: ORG_ID,
    owner: 'u1',
    channel: 'text',
    createdAt: Date.now(),
    history: [{ role: 'user', content: 'Hi', at: Date.now() }],
  }) as never;

describe('a turn and its memory', () => {
  beforeEach(() => {
    saved = false;
    failSave = false;
  });

  it('without overlap, the reply waits for the memory to be saved', async () => {
    let returned = false;
    const turn = liveTurn(session(), new DiagnosisDraft()).then((r) => {
      returned = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(returned).toBe(false);
    finishSave();
    const r = await turn;
    expect(saved).toBe(true);
    expect(r.reply).toBe('Hello again.');
  });

  it('with overlap, the reply comes first and the save is handed back to wait for', async () => {
    const r = await liveTurn(session(), new DiagnosisDraft(), { overlap: true });
    expect(r.reply).toBe('Hello again.');
    expect(saved).toBe(false);
    finishSave();
    await r.remembered;
    expect(saved).toBe(true);
  });

  it('a failed save is reported, never thrown into the reply', async () => {
    failSave = true;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await liveTurn(session(), new DiagnosisDraft(), { overlap: true });
    expect(r.reply).toBe('Hello again.');
    // Settles either way: the route awaits it next to the voice.
    await expect(r.remembered).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalledWith('could not remember the conversation:', 'database down');
    quiet.mockRestore();
  });
});
