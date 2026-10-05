import { z } from 'zod';

/**
 * The Builder's entire vocabulary.
 *
 * The model does not write to the database and does not call APIs. It picks
 * actions from this catalog and fills in typed arguments. Code validates the
 * plan, shows it to the owner, then applies it — the same way every time.
 *
 * Adding a capability means adding one module, not editing a prompt.
 */

export interface BuildContext {
  orgId: string;
  /** Org-scoped database handle. Cannot reach another org's rows. */
  db: OrgScopedDb;
}

/** Narrow surface an action is allowed to touch. Keeps actions honest. */
export interface OrgScopedDb {
  insert<T extends Record<string, unknown>>(table: string, row: T): Promise<{ id: string }>;
  insertMany<T extends Record<string, unknown>>(table: string, rows: T[]): Promise<{ id: string }[]>;
  selectOne<T>(table: string, match: Record<string, unknown>): Promise<T | null>;
  /**
   * Rows in this org matching a filter.
   *
   * Added for a2p.register, which has to read back the messages the build
   * actually created — a carrier reviewer compares the samples on a campaign
   * against real traffic, so they cannot be written for the registrar.
   *
   * It widens what an action may do, so it is worth being clear about what it
   * does not: the handle is org-scoped before an action ever sees it, and
   * there is no method here that builds an unscoped query. Reading your own
   * tenant's rows is not the capability this interface exists to withhold.
   */
  selectMany<T>(table: string, match: Record<string, unknown>): Promise<T[]>;
  /**
   * Change a row that already exists.
   *
   * Added for appointment.enable, which writes a reminder schedule onto the
   * org — a column on a row nobody here created.
   *
   * Worth being explicit about what that means for rollback, because it is the
   * one place an action can leave something behind. An Effect is what rollback
   * deletes, so an update returns none: undoing a failed plan must not delete
   * the org. The cost is that a column written by a plan that later failed
   * keeps its new value. For a reminder schedule that is the right trade — a
   * stale schedule is a small wrong thing and a deleted org is a catastrophic
   * one — but an action that updates something a client depends on being
   * correct should think twice and probably insert instead.
   */
  update(table: string, id: string, patch: Record<string, unknown>): Promise<void>;
  deleteById(table: string, id: string): Promise<void>;
}

/** What an action created. Used to roll back and to explain what was built. */
export interface Effect {
  entity: string;
  entityId: string;
  /**
   * A row this build changed rather than made: rollback writes these values
   * back instead of deleting it. Used when a rebuilt workflow retires the one
   * it replaces — a failed build must leave the old one running.
   */
  restore?: Record<string, unknown>;
}

export interface BuildAction<TInput extends z.ZodTypeAny = z.ZodTypeAny> {
  /** Stable id, e.g. "pipeline.create". Referenced by build plans forever. */
  id: string;
  /** One line for the model, so it knows when to reach for this. */
  description: string;
  /** Arguments. The model produces valid input or the call is retried. */
  input: TInput;
  /** One plain sentence the owner reads and approves. No jargon. */
  preview(input: z.infer<TInput>): string;
  /** Actions that must run first. The executor resolves the order. */
  requires?: string[];
  apply(ctx: BuildContext, input: z.infer<TInput>): Promise<Effect[]>;
}

/**
 * Define an action with its input type inferred.
 *
 * Annotating `const x: BuildAction = {...}` widens the schema generic and
 * `apply` loses its argument types. This keeps them, so an action's body is
 * fully checked against its own schema.
 */
export function defineAction<T extends z.ZodTypeAny>(action: BuildAction<T>): BuildAction<T> {
  return action;
}

export const PlannedAction = z.object({
  actionId: z.string(),
  input: z.unknown(),
});
export type PlannedAction = z.infer<typeof PlannedAction>;

/** The most actions one plan may carry. Stated to the Builder, not left for it to discover. */
export const MAX_PLAN_ACTIONS = 20;

export const BuildPlan = z.object({
  actions: z.array(PlannedAction).min(1).max(MAX_PLAN_ACTIONS),
});
export type BuildPlan = z.infer<typeof BuildPlan>;

/** Typed registry. The Builder's tool list is generated from this. */
export class Catalog {
  private readonly actions = new Map<string, BuildAction>();

  register(action: BuildAction): this {
    if (this.actions.has(action.id)) throw new Error(`Duplicate action: ${action.id}`);
    this.actions.set(action.id, action);
    return this;
  }

  get(id: string): BuildAction | undefined {
    return this.actions.get(id);
  }

  all(): BuildAction[] {
    return [...this.actions.values()];
  }

  /**
   * Validate a model-produced plan against the catalog and order it by
   * dependency. Returns a typed, safe-to-execute plan or an error list —
   * never throws on bad model output, which is expected input here.
   */
  resolve(plan: BuildPlan):
    | { ok: true; steps: { action: BuildAction; input: unknown }[] }
    | { ok: false; errors: string[] } {
    const errors: string[] = [];
    const steps: { action: BuildAction; input: unknown }[] = [];

    for (const [i, planned] of plan.actions.entries()) {
      const action = this.actions.get(planned.actionId);
      if (!action) {
        errors.push(`Step ${i + 1}: unknown action "${planned.actionId}"`);
        continue;
      }
      const parsed = action.input.safeParse(planned.input);
      if (!parsed.success) {
        /**
         * Every problem, and which field each one is about.
         *
         * This used to report `issues[0].message` alone, which for a missing
         * field is the word "Required" and nothing else. The Builder is handed
         * these to correct itself, and "Required" does not say what to add —
         * so it guessed, failed the same way, and burned its whole turn
         * budget. Measured on three plans: 85 seconds each, $0.21 between
         * them, and no plan at the end of it.
         *
         * The path is the entire fix. `name: Required` is actionable;
         * `Required` is a riddle.
         */
        const problems = parsed.error.issues
          .map((issue) => {
            const where = issue.path.join('.');
            return where ? `${where}: ${issue.message}` : issue.message;
          })
          .join('; ');
        errors.push(`Step ${i + 1} (${action.id}): ${problems || 'invalid input'}`);
        continue;
      }
      steps.push({ action, input: parsed.data });
    }
    if (errors.length) return { ok: false, errors };

    const ordered = topoSort(steps);
    if (!ordered) return { ok: false, errors: ['Action dependencies form a cycle'] };
    return { ok: true, steps: ordered };
  }
}

/**
 * Order steps so dependencies run first.
 *
 * Plans are at most 20 steps, so a plain Kahn's algorithm is the right tool —
 * linear, obvious, and no library. Returns null on a cycle.
 */
function topoSort(
  steps: { action: BuildAction; input: unknown }[],
): { action: BuildAction; input: unknown }[] | null {
  const present = new Set(steps.map((s) => s.action.id));
  const indegree = new Map<number, number>();
  const dependents = new Map<number, number[]>();

  steps.forEach((step, i) => {
    const deps = (step.action.requires ?? []).filter((d) => present.has(d));
    indegree.set(i, deps.length);
    for (const dep of deps) {
      const from = steps.findIndex((s) => s.action.id === dep);
      dependents.set(from, [...(dependents.get(from) ?? []), i]);
    }
  });

  const queue = [...indegree.entries()].filter(([, n]) => n === 0).map(([i]) => i);
  const out: typeof steps = [];

  while (queue.length) {
    const i = queue.shift()!;
    out.push(steps[i]);
    for (const j of dependents.get(i) ?? []) {
      const n = indegree.get(j)! - 1;
      indegree.set(j, n);
      if (n === 0) queue.push(j);
    }
  }
  return out.length === steps.length ? out : null;
}
