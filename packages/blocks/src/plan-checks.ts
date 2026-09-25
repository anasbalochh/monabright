/**
 * What a plan has to make sense as a whole.
 *
 * Every action's input is checked on its own by its schema. These are the
 * rules that only exist between actions — and each of them was a plan that
 * passed every schema and would have built something that never runs.
 */

interface Step {
  action: { id: string };
  input: unknown;
}

interface SequenceInput {
  name: string;
}
interface TriggerInput {
  name: string;
  kind: string;
  onStage?: string;
  sequenceName: string;
}
interface PipelineInput {
  name: string;
  stages: string[];
}

export function planProblems(steps: Step[]): string[] {
  const inputs = <T>(id: string) => steps.filter((s) => s.action.id === id).map((s) => s.input as T);
  const sequences = inputs<SequenceInput>('sequence.create');
  const triggers = inputs<TriggerInput>('trigger.create');
  const pipelines = inputs<PipelineInput>('pipeline.create');
  const problems: string[] = [];

  /**
   * A follow-up nothing starts.
   *
   * Seen in a real plan: "No Show Recovery", "Thinking It Over Follow-Up" and
   * "New Client Onboarding" built with no trigger for any of them. Each would
   * have sat in the CRM looking like automation and never sent a message.
   *
   * One sequence may go without: it is what a new lead starts when they arrive
   * and no trigger on the first stage says otherwise (see addLead). A second
   * has no way in at all.
   */
  const started = new Set(triggers.map((t) => t.sequenceName));
  const unstarted = sequences.filter((s) => !started.has(s.name));
  if (unstarted.length > 1) {
    const [, ...rest] = unstarted;
    for (const s of rest) {
      problems.push(
        `sequence "${s.name}" has nothing that starts it. Add a trigger.create for it — a ` +
          'stage_change on the stage that means it (a "No Show" stage for a no-show follow-up), or a ' +
          'date_field / birthday for a date — or remove it. Only one sequence may go without a ' +
          `trigger, and that one is what new leads start: here that is "${unstarted[0]!.name}".`,
      );
    }
  }

  // A trigger naming a sequence the plan does not build.
  const built = new Set(sequences.map((s) => s.name));
  for (const t of triggers) {
    if (!built.has(t.sequenceName)) {
      problems.push(`trigger "${t.name}" starts "${t.sequenceName}", which this plan does not create.`);
    }
  }

  /**
   * A stage that is not on the pipeline.
   *
   * Checked when the build runs as well, but by then the owner has approved
   * the plan and the only answer left is a failed build. Here it goes back to
   * the Builder instead.
   */
  if (pipelines.length) {
    const stages = new Set(pipelines.flatMap((p) => p.stages));
    for (const t of triggers) {
      if (t.kind === 'stage_change' && t.onStage && !stages.has(t.onStage)) {
        problems.push(
          `trigger "${t.name}" fires on stage "${t.onStage}", which is not on the pipeline ` +
            `(${[...stages].join(', ')}). Add the stage to pipeline.create or use one of these.`,
        );
      }
    }
  }

  return problems;
}
