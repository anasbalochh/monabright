/**
 * Model routing.
 *
 * The ONLY place in the repo where a model id appears. A model change is a
 * one-line diff here, not an audit of the codebase.
 */

export const MODELS = {
  /** Judgment where being wrong is expensive. */
  opus: 'claude-opus-5',
  /** Well-specified work with a schema to hit. */
  sonnet: 'claude-sonnet-5',
  /** Conversation and classification, where latency is the product. */
  haiku: 'claude-haiku-4-5',
} as const;

export type Task =
  | 'coach.converse'
  | 'coach.diagnose'
  | 'builder.plan'
  | 'extract.repair'
  | 'extract.read'
  | 'insight.narrate'
  | 'inbound.classify';

/**
 * Which model does which job.
 *
 * The split is by cost of being wrong, not by how impressive the job sounds.
 *
 * Two measurements decided this, both from agent_runs on real conversations:
 *
 *   - Cost. Conversational turns were 95% of the bill — $2.71 of $2.86 across
 *     two test interviews — because an interview is 16+ turns and every one of
 *     them ran on the most expensive model.
 *   - Latency. Those turns averaged **13.8 seconds**; the Haiku check averaged
 *     **1.4**. The Coach is meant to work over a phone call, and fourteen
 *     seconds of silence after a question is not a conversation. On voice this
 *     is not a cost tradeoff at all — Opus simply does not fit the channel.
 *
 * What stays on Opus is what cannot be re-run cheaply if it is wrong: deciding
 * what is actually costing this agent money, and repairing a portal page map
 * (a confidently wrong repair puts wrong numbers on every client's dashboard,
 * which the brief calls out as worse than a visible failure).
 */
const ROUTES: Record<Task, string> = {
  // Asking the next question. High volume, latency-critical, low cost of a
  // mediocre turn — the owner simply answers the next one.
  'coach.converse': MODELS.haiku,
  // Deciding what to build. One call per conversation, and being wrong here
  // means building the wrong CRM.
  'coach.diagnose': MODELS.opus,
  // Choosing actions from a fixed catalog against a schema. Well specified,
  // and the executor validates the result before anything is built.
  'builder.plan': MODELS.sonnet,
  // A wrong repair reaches every client's dashboard silently. Stays on Opus.
  'extract.repair': MODELS.opus,
  'extract.read': MODELS.sonnet,
  'insight.narrate': MODELS.sonnet,
  'inbound.classify': MODELS.haiku,
};

/**
 * Per-task override, so routing can be tuned against the eval without a deploy.
 *
 * MODEL_COACH_CONVERSE=claude-sonnet-5 npm run eval
 *
 * This exists because the routing above is a measured guess until the eval
 * says otherwise, and comparing two configurations should not require editing
 * this file and remembering to put it back.
 */
function override(task: Task): string | undefined {
  const key = 'MODEL_' + task.replace('.', '_').toUpperCase();
  const value = process.env[key];
  return value && value.trim() ? value.trim() : undefined;
}

export function modelFor(task: Task): string {
  return override(task) ?? ROUTES[task];
}

/**
 * USD per million tokens. Cache reads are 0.1x input.
 *
 * Two of these were wrong before, which mattered more than it looks: the spend
 * cap and every per-tenant cost figure read from this table. Sonnet was priced
 * at Sonnet 4.6's rate rather than Sonnet 5's, and Haiku was simply low.
 * Re-check against the pricing page when a model is added.
 */
const PRICING: Record<string, { input: number; output: number; cacheRead: number }> = {
  [MODELS.opus]: { input: 5, output: 25, cacheRead: 0.5 },
  [MODELS.sonnet]: { input: 2, output: 10, cacheRead: 0.2 },
  [MODELS.haiku]: { input: 1, output: 5, cacheRead: 0.1 },
};

/**
 * What a run cost.
 *
 * Four token types, each at its own rate. Cache writes are the one most easily
 * forgotten — they bill at 1.25x input for the 5-minute TTL, so a run that
 * writes a lot of cache and reads none is more expensive than an uncached one,
 * not cheaper. Leaving them out understates every figure.
 */
export function costUsd(
  model: string,
  usage: { input: number; output: number; cacheRead: number; cacheWrite?: number },
): number {
  const p = PRICING[model];
  if (!p) return 0;
  return (
    (usage.input * p.input +
      usage.output * p.output +
      usage.cacheRead * p.cacheRead +
      (usage.cacheWrite ?? 0) * p.input * 1.25) /
    1_000_000
  );
}
