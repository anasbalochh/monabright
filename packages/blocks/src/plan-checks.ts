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

  // Two sequences under one name: a trigger could only ever find one of them.
  const seen = new Set<string>();
  for (const s of sequences) {
    const k = s.name.trim().toLowerCase();
    if (seen.has(k)) problems.push(`two sequences are named "${s.name}". Give each its own name.`);
    seen.add(k);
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
