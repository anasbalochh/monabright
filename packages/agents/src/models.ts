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
  // The conversation itself. Was Haiku, for speed and cost. Moved to Sonnet
  // on the owner's decision (2026-10-06): side by side on the same agent,
  // Haiku read as scripted questions — three of four replies ended on a
  // question, and one was "I'll save what you just told me" — while Sonnet
  // understood, encouraged and asked less. The coach is the product the
  // client judges; the turns cost a few cents more and run at low effort.
  'coach.converse': MODELS.sonnet,
  // Deciding what to build. One call per conversation.
  //
  // Was Opus. Moved to Sonnet at low effort on the owner's instruction to cut
  // cost and time, and it is a defensible place to economise: the diagnosis is
  // shown to the owner and nothing is built until they have read and approved
  // it, so a weaker call is caught by a person rather than shipped.
  'coach.diagnose': MODELS.sonnet,
  // Choosing actions from a fixed catalog against a schema.
  //
  // Was Sonnet, and measured there at 14,775 output tokens, $0.21 and 128
  // seconds for one plan — most of it thinking — against a hosting limit of
  // 60. Haiku does not think unless asked and writes several times faster,
  // for a fifth of the price. The safety net is the one that was always there:
  // submit_plan validates every plan against the catalog and hands problems
  // back for correction, and the executor validates again before anything is
  // built. A wrong plan is refused, not built.
  'builder.plan': MODELS.haiku,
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

/**
 * Whether a model takes adaptive thinking and an effort level.
 *
 * Haiku 4.5 does not: `output_config.effort` is an error there, and its
 * thinking is the older budgeted kind. Sending the newer shape to it is a 400
 * on every call — which is exactly what moving the Builder onto Haiku would
 * have done, since the Builder asks for low effort. So the request is shaped
 * by what the model accepts, here, where the model ids live.
 */
export function supportsEffort(model: string): boolean {
  return !/haiku/i.test(model);
}
