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

describe('a field the contact already has is not defined twice', () => {
  // Seen in production: "First Name" and "Last Name" defined as custom fields.
  const plan = (input: Record<string, unknown>) =>
    ({ actions: [{ actionId: 'field.define', input: { kind: 'text', ...input } }] }) as never;

  it.each([
    ['first_name', 'First Name'],
    ['last_name', 'Last Name'],
    ['fname', 'First name'],
    ['email_address', 'Email'],
    ['phone', 'Phone number'],
  ])('%s / %s is sent back to the Builder, saying why', async (key, label) => {
    const { previewPlan } = await import('../packages/blocks/src/executor.js');
    const result = previewPlan(plan({ key, label }));
    expect(result.ok).toBe(false);
    expect(result.errors!.join(' ')).toMatch(/already on every contact/);
  });

  it('a field that belongs to the business still goes through', async () => {
    const { previewPlan } = await import('../packages/blocks/src/executor.js');
    expect(previewPlan(plan({ key: 'date_of_birth', label: 'Date of birth', kind: 'date' })).ok).toBe(true);
    expect(previewPlan(plan({ key: 'policy_type', label: 'Policy type' })).ok).toBe(true);
  });

  it('and the Builder is told before it tries', async () => {
    const { builderSystemPrompt } = await import('../packages/agents/src/builder.js');
    expect(builderSystemPrompt()).toMatch(/already has first name, last name/);
  });
});

describe('a run whose job is a tool call, ended in prose', () => {
  /** Answers in prose first, then with the call if asked again. */
  function proseThenCall(calls: { n: number; sent: unknown[] }) {
    return async (req: { model: string; messages: unknown[]; tool_choice?: unknown }) => {
      calls.n++;
      calls.sent.push(req);
      const content =
        calls.n === 1
          ? [{ type: 'text', text: 'Here is what I would build: a pipeline and a sequence.' }]
          : [{ type: 'tool_use', id: `c${calls.n}`, name: 'submit_plan', input: {} }];
      return {
        id: `m${calls.n}`,
        type: 'message',
        role: 'assistant',
        model: req.model,
        content,
        stop_reason: calls.n === 1 ? 'end_turn' : 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as never;
    };
  }

  const opts = (db: OrgDb, calls: { n: number; sent: unknown[] }, mustCallTool: boolean) => ({
    db,
    task: 'builder.plan' as const,
    agent: 'builder',
    system: 'test',
    maxTurns: 4,
    mustCallTool,
    messages: [{ role: 'user' as const, content: 'plan' }],
    create: proseThenCall(calls) as never,
    stopWhen: () => true,
    tools: [{ name: 'submit_plan', description: 'x', input_schema: { type: 'object' as const }, run: async () => ({ accepted: true }) }],
  });

  it('is reminded once and then submits — seen: Haiku described the plan and stopped', async () => {
    const { db } = stubDb();
    const calls = { n: 0, sent: [] as unknown[] };
    await runAgent(opts(db, calls, true));
    expect(calls.n).toBe(2);
    const last = (calls.sent[1] as { messages: { role: string; content: unknown }[] }).messages.at(-1)!;
    expect(JSON.stringify(last.content)).toMatch(/call submit_plan/);
  });

  it('never by forcing the tool, which skipped the scoping and overfilled the plan', async () => {
    const { db } = stubDb();
    const calls = { n: 0, sent: [] as unknown[] };
    await runAgent(opts(db, calls, true));
    for (const req of calls.sent) expect((req as { tool_choice?: unknown }).tool_choice).toBeUndefined();
  });

  it('without it, prose ends the run as it always did', async () => {
    const { db } = stubDb();
    const calls = { n: 0, sent: [] as unknown[] };
    await runAgent(opts(db, calls, false));
    expect(calls.n).toBe(1);
  });
});

describe('a plan over the limit is told by how much', () => {
  it('the count and how many to drop, not zod\'s "at most 20 element(s)"', async () => {
    // Measured: answered by dropping one action at a time, 25 → 22, no plan.
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const actions = Array.from({ length: 25 }, () => ({ actionId: 'field.define', input: {} }));
    const out = (await submitPlanTool(() => {}).run({ actions })) as { accepted: boolean; problems: string[] };
    expect(out.accepted).toBe(false);
    expect(out.problems[0]).toMatch(/25 actions and the limit is 20\. Remove at least 5/);
  });

  it('and the limit is in the tool schema the model reads', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const schema = submitPlanTool(() => {}).input_schema as { properties: { actions: { maxItems: number } } };
    expect(schema.properties.actions.maxItems).toBe(20);
  });
});

describe('a plan is checked as a whole, not only action by action', () => {
  const pipeline = { actionId: 'pipeline.create', input: { name: 'Leads', stages: ['New Lead', 'Contacted', 'No Show'] } };
  const seq = (name: string) => ({
    actionId: 'sequence.create',
    input: {
      name,
      channel: 'sms',
      steps: [{ delayMinutes: 0, body: 'Hi {{first_name}}, this is Tunde. Reply STOP to opt out.' }],
    },
  });
  const onStage = (name: string, stage: string, sequenceName: string) => ({
    actionId: 'trigger.create',
    input: { name, kind: 'stage_change', onStage: stage, sequenceName },
  });

  it('a trigger on a stage the pipeline does not have is sent back before the owner approves it', async () => {
    const { planProblems } = await import('../packages/blocks/src/plan-checks.js');
    const steps = [pipeline, seq('No Show Recovery'), onStage('No show', 'Missed', 'No Show Recovery')]
      .map((a) => ({ action: { id: a.actionId }, input: a.input }));
    expect(planProblems(steps).join(' ')).toMatch(/"Missed", which is not on the pipeline/);
  });

  it('a trigger for a sequence the plan never creates is sent back', async () => {
    const { planProblems } = await import('../packages/blocks/src/plan-checks.js');
    const steps = [pipeline, seq('A'), onStage('t', 'No Show', 'B')].map((a) => ({ action: { id: a.actionId }, input: a.input }));
    expect(planProblems(steps).join(' ')).toMatch(/starts "B", which this plan does not create/);
  });

});

/** The findings about things added, leaving aside things left out. */
const extras = (problems: string[]) => problems.filter((p) => !/but not in this plan/.test(p));

describe('the build is the summary the owner approved, nothing more', () => {
  // Seen: a summary asking for one SMS follow-up became a plan with no-show,
  // thinking-it-over, onboarding, renewal and birthday sequences as well.
  const requested = {
    pipelines: [{ name: 'Life Insurance Pipeline', stages: ['New Lead', 'Contacted'] }],
    sequences: [
      { name: 'Bought Lead Follow-Up', channel: 'sms' as const, stepCount: 5 },
      { name: 'Bought Lead Follow-Up Email', channel: 'email' as const, stepCount: 3 },
    ],
    forms: [],
    dashboards: ['Cases Written vs Target'],
    modules: [],
    trackTeam: false,
    customFields: [],
  };
  const plan = (...actions: { actionId: string; input: unknown }[]) => ({ actions }) as never;
  const seq = (name: string) => ({ actionId: 'sequence.create', input: { name } });

  it('exactly what was asked for goes through', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    expect(
      beyondRequest(
        plan(
          { actionId: 'consent.enable', input: {} },
          { actionId: 'notify.enable', input: {} },
          { actionId: 'pipeline.create', input: { name: 'Life Insurance Pipeline' } },
          seq('Bought Lead Follow-Up'),
          seq('bought lead follow-up email'),
          { actionId: 'dashboard.create', input: { name: 'Cases Written vs Target' } },
        ),
        requested,
      ),
    ).toEqual([]);
  });

  it('a follow-up nobody asked for is sent back, with the names that were asked for', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const problems = extras(beyondRequest(plan(seq('Bought Lead Follow-Up'), seq('No Show Recovery')), requested));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/sequence "No Show Recovery" is not in the approved summary/);
    expect(problems[0]).toMatch(/"Bought Lead Follow-Up Email"/);
  });

  it('so is a renamed one, a field nobody asked for, and team tracking that was not requested', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const problems = beyondRequest(
      plan(
        { actionId: 'pipeline.create', input: { name: 'Lead Pipeline' } },
        { actionId: 'field.define', input: { key: 'license_exam_status' } },
        { actionId: 'team.enable', input: {} },
      ),
      requested,
    );
    expect(problems.join(' ')).toMatch(/pipeline "Lead Pipeline"/);
    expect(problems.join(' ')).toMatch(/custom field "license_exam_status"/);
    expect(problems.join(' ')).toMatch(/team\.enable/);
  });

  it('but the date a requested trigger reads is allowed', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const withBirthday = { ...requested, sequences: [{ name: 'Birthday Message', channel: 'sms' as const, stepCount: 1 }] };
    expect(
      extras(
        beyondRequest(
          plan(
            seq('Birthday Message'),
            { actionId: 'field.define', input: { key: 'date_of_birth' } },
            { actionId: 'trigger.create', input: { sourceField: 'date_of_birth', sequenceName: 'Birthday Message' } },
          ),
          withBirthday,
        ),
      ),
    ).toEqual([]);
  });

  it('checked where the plan is submitted, so the Builder fixes it in the same run', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const out = (await submitPlanTool(() => {}, requested).run({
      actions: [{ actionId: 'sequence.create', input: { name: 'No Show Recovery', channel: 'sms', template: 'no_show' } }],
    })) as { accepted: boolean; problems: string[] };
    expect(out.accepted).toBe(false);
    expect(out.problems.join(' ')).toMatch(/not in the approved summary/);
  });

  it('and the prompt no longer hands it a list of extra things to build', async () => {
    const { builderSystemPrompt, scenarioBrief } = await import('../packages/agents/src/builder.js');
    expect(builderSystemPrompt()).toMatch(/nothing else/);
    expect(builderSystemPrompt()).not.toMatch(/Build the patterns it lists/);
    expect(scenarioBrief).toBeTypeOf('function');
  });
});

describe('after the summary is written', () => {
  it('Sage is told how a change is actually made, and not to claim one it did not make', async () => {
    // Seen: "Done. Your builder has everything." three times, nothing changed.
    const { briefing } = await import('../packages/agents/src/interview.js');
    const note = briefing(
      { recommendation: { headline: 'A pipeline and a text follow-up' } },
      [{ role: 'user', content: 'remove the texts' }],
      { turnsTaken: 30, maxTurns: 24 },
    );
    expect(note).toMatch(/call complete_diagnosis/);
    expect(note).toMatch(/Never say something was changed/);
    expect(note).toMatch(/already been handed to the Builder/);
  });

  it('carrier registration is refused when no text follow-up was asked for', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const emailOnly = {
      pipelines: [],
      sequences: [{ name: 'Follow-Up Email', channel: 'email' as const, stepCount: 3 }],
      forms: [],
      dashboards: [],
      modules: [],
      trackTeam: false,
      customFields: [],
    };
    const problems = beyondRequest({ actions: [{ actionId: 'a2p.register', input: {} }] } as never, emailOnly, true);
    expect(problems.join(' ')).toMatch(/only for text messages/);
  });
});

describe('only what this deployment actually has', () => {
  it('carrier registration is refused while no carrier is connected, even for a text follow-up', async () => {
    // The owner: "why did you do a thing which we do not have".
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const sms = {
      pipelines: [],
      sequences: [{ name: 'Follow-Up', channel: 'sms' as const, stepCount: 3 }],
      forms: [],
      dashboards: [],
      modules: [],
      trackTeam: false,
      customFields: [],
    };
    const plan = { actions: [{ actionId: 'a2p.register', input: {} }] } as never;
    expect(beyondRequest(plan, sms, false).join(' ')).toMatch(/no text-message carrier is connected/);
    expect(beyondRequest(plan, sms, true).filter((p) => /a2p/.test(p))).toEqual([]);
  });
});

describe('two follow-ups under one name', () => {
  it('are told apart at approval, so a trigger can find each — seen: the build failed on it', async () => {
    const { distinctSequenceNames } = await import('../packages/shared/src/diagnosis.js');
    const out = distinctSequenceNames({
      pipelines: [],
      sequences: [
        { name: 'Bought lead follow-up', channel: 'sms', stepCount: 5 },
        { name: 'Bought lead follow-up', channel: 'email', stepCount: 5 },
        { name: 'Referral thank-you', channel: 'email', stepCount: 1 },
      ],
      forms: [],
      dashboards: [],
      modules: [],
      trackTeam: false,
      customFields: [],
    });
    expect(out.sequences.map((s) => s.name)).toEqual([
      'Bought lead follow-up (text)',
      'Bought lead follow-up (email)',
      'Referral thank-you',
    ]);
  });

  it('and a plan that still has two is sent back', async () => {
    const { planProblems } = await import('../packages/blocks/src/plan-checks.js');
    const seq = (name: string) => ({ action: { id: 'sequence.create' }, input: { name } });
    expect(planProblems([seq('A'), seq('a')]).join(' ')).toMatch(/two sequences are named/);
  });
});

describe('nothing in the summary is left out of the build', () => {
  it('a plan that drops the approved lead form is sent back', async () => {
    const { beyondRequest } = await import('../packages/agents/src/builder.js');
    const requested = {
      pipelines: [{ name: 'Lead pipeline', stages: ['New', 'Won'] }],
      sequences: [],
      forms: [{ name: 'Lead capture form' }],
      dashboards: [],
      modules: [],
      trackTeam: true,
      customFields: [],
    };
    const problems = beyondRequest(
      { actions: [{ actionId: 'pipeline.create', input: { name: 'Lead pipeline' } }] } as never,
      requested,
    );
    expect(problems.join(' ')).toMatch(/form "Lead capture form" is in the approved summary but not in this plan/);
    expect(problems.join(' ')).toMatch(/team tracking is in the approved summary/);
  });
});

describe('only what was asked for is built', () => {
  const empty = { pipelines: [], sequences: [], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [] };
  const followUp = { ...empty, sequences: [{ name: 'BPM Follow-Up', channel: 'sms' as const, stepCount: 5 }] };

  it('no lead form or dashboard nobody asked for', async () => {
    const { withCore } = await import('../packages/shared/src/diagnosis.js');
    const out = withCore(followUp, { hasCrm: false });
    expect(out.forms).toEqual([]);
    expect(out.dashboards).toEqual([]);
  });

  it('a first follow-up on an empty account gets a pipeline to start from', async () => {
    const { withCore } = await import('../packages/shared/src/diagnosis.js');
    expect(withCore(followUp, { hasCrm: false }).pipelines).toHaveLength(1);
    expect(withCore(followUp, { hasCrm: true }).pipelines).toEqual([]);
    expect(withCore(empty, { hasCrm: false }).pipelines).toEqual([]);
  });

  it('what the conversation did ask for is kept as it was', async () => {
    const { withCore } = await import('../packages/shared/src/diagnosis.js');
    const out = withCore(
      { ...empty, pipelines: [{ name: 'Mine', stages: ['A', 'B'] }], forms: [{ name: 'Quote request' }], dashboards: ['Points'] },
      { hasCrm: false },
    );
    expect(out.pipelines[0]!.name).toBe('Mine');
    expect(out.forms).toEqual([{ name: 'Quote request' }]);
    expect(out.dashboards).toEqual(['Points']);
  });
});

describe('the dashboard measures what the owner is aiming at', () => {
  it('their targets go in, and are tracked — seen: "$250,000 team premium" came out as no target at all', async () => {
    const { withOwnerTargets } = await import('../packages/agents/src/builder.js');
    const out = withOwnerTargets(
      { name: 'Team', metrics: ['Agent CE Status', 'leads_contacted'] },
      [
        { key: 'team_premium', label: 'Team premium', target: 250000, origin: 'agent' },
        { key: 'agent_promotions', label: 'Agents promoted', target: 2, origin: 'agent' },
      ] as never,
    );
    expect(out.targets!.map((t) => t.key)).toEqual(['team_premium', 'agent_promotions']);
    expect(out.metrics!.slice(0, 2)).toEqual(['team_premium', 'agent_promotions']);
  });

  it('a target the plan already has is not doubled', async () => {
    const { withOwnerTargets } = await import('../packages/agents/src/builder.js');
    const out = withOwnerTargets(
      { targets: [{ key: 'team_premium', label: 'Premium', target: 300000 }] },
      [{ key: 'team_premium', label: 'Team premium', target: 250000, origin: 'agent' }] as never,
    );
    expect(out.targets).toHaveLength(1);
    expect(out.targets![0]!.target).toBe(300000);
  });

  it('the same target under another key is not added twice (seen live: every card shown twice)', async () => {
    const { withOwnerTargets, dashboardMetrics } = await import('../packages/agents/src/builder.js');
    const out = withOwnerTargets(
      {
        metrics: ['appointments_set', 'policies_placed'],
        targets: [
          { key: 'appointments_set', label: 'Appointments set', target: 40, deadline: '2026-12-31' },
          { key: 'policies_placed', label: 'Policies placed', target: 15, deadline: '2026-12-31' },
        ],
      },
      [
        { key: 'appointments', label: 'Appointments set', target: 40, deadline: '2026-12-31', origin: 'agent' },
        { key: 'policies', label: 'Policies placed', target: 15, deadline: '2026-12-31', origin: 'agent' },
      ] as never,
    );
    expect(out.targets!.map((t) => t.key)).toEqual(['appointments_set', 'policies_placed']);
    const metrics = dashboardMetrics(out.targets!.map((t) => t.key), false);
    expect(metrics.filter((m) => /appointment/.test(m))).toEqual(['appointments_set']);
    expect(metrics.filter((m) => /polic/.test(m))).toEqual(['policies_placed']);
  });

  it('a dashboard is always on numbers the agent enters, never read from the back office', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    let plan: { actions: { actionId: string; input: { source?: string } }[] } | null = null;
    const out = (await submitPlanTool((p) => (plan = p as never), {
      pipelines: [], sequences: [], forms: [], dashboards: ['Numbers'], modules: [], trackTeam: false, customFields: [],
    } as never).run({
      actions: [{ actionId: 'dashboard.create', input: { name: 'Numbers', source: 'wfg', metrics: ['policies_issued'] } }],
    })) as { accepted: boolean; problems?: string[] };
    expect(out.accepted).toBe(true);
    expect(plan!.actions[0]!.input.source).toBe('manual');
  });

  it('two different targets that count the same kind of thing both stay', async () => {
    const { withOwnerTargets } = await import('../packages/agents/src/builder.js');
    const out = withOwnerTargets(
      { targets: [{ key: 'team_premium', label: 'Team premium', target: 250000 }] },
      [{ key: 'premium_written', label: 'My own premium', target: 60000, origin: 'agent' }] as never,
    );
    expect(out.targets!.map((t) => t.key)).toEqual(['team_premium', 'premium_written']);
  });

  it('a real deadline is accepted — the pattern had lost its backslashes and refused every date', async () => {
    const { previewPlan } = await import('../packages/blocks/src/executor.js');
    const plan = {
      actions: [
        {
          actionId: 'dashboard.create',
          input: { name: 'Numbers', metrics: ['team_premium'], targets: [{ key: 'team_premium', label: 'Team premium', target: 250000, deadline: '2026-12-31' }] },
        },
      ],
    };
    const out = previewPlan(plan as never);
    expect(out.errors?.join(' ') ?? '').not.toMatch(/deadline/);
  });
});

describe('the Coach answers in one round trip', () => {
  /** A model that speaks and takes notes in the same message. */
  function speaksAndRecords(calls: { n: number }) {
    return async (req: { model: string }) => {
      calls.n++;
      return {
        id: `m${calls.n}`,
        type: 'message',
        role: 'assistant',
        model: req.model,
        content: [
          { type: 'text', text: 'Which states are you licensed in?' },
          { type: 'tool_use', id: `c${calls.n}`, name: 'update_diagnosis', input: {} },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as never;
    };
  }
  const base = (db: OrgDb, calls: { n: number }, recordOnlyTools?: string[]) => ({
    db,
    task: 'coach.converse' as const,
    agent: 'coach',
    system: 'test',
    maxTurns: 4,
    messages: [{ role: 'user' as const, content: 'hi' }],
    create: speaksAndRecords(calls) as never,
    ...(recordOnlyTools ? { recordOnlyTools } : {}),
    tools: [{ name: 'update_diagnosis', description: 'x', input_schema: { type: 'object' as const }, run: async () => ({ ok: true }) }],
  });

  it('a reply that only took notes ends the turn — measured at half of every 4–5 s turn', async () => {
    const { db } = stubDb();
    const calls = { n: 0 };
    const out = await runAgent(base(db, calls, ['update_diagnosis']));
    expect(calls.n).toBe(1);
    expect(out.text).toBe('Which states are you licensed in?');
  });

  it('without it, the notes go back for a second call as before', async () => {
    const { db } = stubDb();
    const calls = { n: 0 };
    await runAgent(base(db, calls));
    expect(calls.n).toBeGreaterThan(1);
  });
});

describe('the summary is said from the judgement, not by a third call', () => {
  it('in the owner\'s own terms, with the way to check it', async () => {
    const { DiagnosisDraft, summaryReply } = await import('../packages/agents/src/coach.js');
    const draft = new DiagnosisDraft();
    draft.merge({ recommendation: { headline: 'Put a follow-up behind every lead.', rationale: 'They sit after one call.', expectedOutcome: 'More of them answered.' } } as never);
    const text = summaryReply(draft);
    expect(text).toMatch(/set up for you|help most|plan I'd put in place/);
    expect(summaryReply(draft, 'text', 'Hasan')).toMatch(/Hasan/);
    expect(text).toMatch(/Put a follow-up behind every lead/);
    expect(text).toMatch(/Review my summary/);
    expect(summaryReply(draft, 'voice')).not.toMatch(/\*\*/);
  });

  it('and nothing when there is no judgement yet', async () => {
    const { DiagnosisDraft, summaryReply } = await import('../packages/agents/src/coach.js');
    expect(summaryReply(new DiagnosisDraft())).toBe('');
  });
});

describe('the Coach says and records in one call', () => {
  it('a call with the reply in "say" and no text ends the turn with that reply', async () => {
    const { runAgent } = await import('../packages/agents/src/run.js');
    const { db } = stubDb();
    let n = 0;
    const out = await runAgent({
      db,
      task: 'coach.converse',
      agent: 'coach',
      system: 'test',
      maxTurns: 4,
      messages: [{ role: 'user', content: 'hi' }],
      recordOnlyTools: ['update_diagnosis'],
      create: (async (req: { model: string }) => {
        n++;
        return {
          id: `m${n}`,
          type: 'message',
          role: 'assistant',
          model: req.model,
          content: [{ type: 'tool_use', id: `c${n}`, name: 'update_diagnosis', input: { say: 'Which states are you licensed in?', practice: { yearsWriting: 6 } } }],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        };
      }) as never,
      tools: [{ name: 'update_diagnosis', description: 'x', input_schema: { type: 'object' }, run: async () => ({ ok: true }) }],
    });
    expect(n).toBe(1);
    expect(out.text).toBe('Which states are you licensed in?');
  });

  it('"say" is not a fact about the business, and JSON sent as a string is still recorded', async () => {
    const { DiagnosisDraft, coachTools } = await import('../packages/agents/src/coach.js');
    const draft = new DiagnosisDraft();
    const update = coachTools(draft).find((t) => t.name === 'update_diagnosis')!;
    const out = (await update.run({
      say: 'And how many agents are under you?',
      painPoints: JSON.stringify([{ area: 'lead_followup', evidence: 'If they do not answer the first call we forget them', ownerSeverity: 5 }]),
    })) as { ok: boolean; notRecorded?: string[] };
    expect(out.ok).toBe(true);
    expect(out.notRecorded).toBeUndefined();
    const d = draft.get() as Record<string, unknown>;
    expect(d.say).toBeUndefined();
    expect((d.painPoints as unknown[]).length).toBe(1);
  });

  it('a deadline in the past is the wrong year, not a target already missed', async () => {
    const { upcoming } = await import('../packages/agents/src/coach.js');
    const today = new Date('2026-09-26T12:00:00Z');
    expect(upcoming('2024-12-31', today)).toBe('2026-12-31');
    expect(upcoming('2026-03-01', today)).toBe('2027-03-01');
    expect(upcoming('2026-12-31', today)).toBe('2026-12-31');
    expect(upcoming('end of year', today)).toBe('end of year');
  });
});

describe("business details are the Builder's", () => {
  it('a website told to Sage is not recorded by her', async () => {
    const { DiagnosisDraft, coachTools } = await import('../packages/agents/src/coach.js');
    const draft = new DiagnosisDraft();
    const update = coachTools(draft).find((t) => t.name === 'update_diagnosis')!;
    const out = (await update.run({ business: { website: 'reedfinancialgroup.com' } })) as { notRecorded?: string[] };
    expect(out.notRecorded?.join(' ')).toMatch(/business/);
  });
});

describe('the judgement is one call', () => {
  it('two follow-ups with one name are named apart in code, not sent back', async () => {
    const { distinctNames } = await import('../packages/agents/src/coach.js');
    const out = distinctNames([
      { name: 'New lead follow-up', channel: 'sms' },
      { name: 'new lead follow-up', channel: 'email' },
      { name: 'No-show', channel: 'sms' },
      { name: 'No-show', channel: 'sms' },
    ]);
    expect(out.map((s) => s.name)).toEqual(['New lead follow-up (text)', 'new lead follow-up (email)', 'No-show (text)', 'No-show (text) 2']);
  });

  it('a spoken summary keeps its sentences apart', async () => {
    const { DiagnosisDraft, summaryReply } = await import('../packages/agents/src/coach.js');
    const draft = new DiagnosisDraft();
    draft.merge({ recommendation: { headline: 'Put a follow-up behind every lead', rationale: 'r', expectedOutcome: 'e' } } as never);
    expect(summaryReply(draft, 'voice')).toMatch(/every lead\. The full summary/);
  });
});

describe('the words shown are the reply, not the greeting before it', () => {
  it('of several record-only calls that speak, the last one is what the agent reads', async () => {
    const { runAgent } = await import('../packages/agents/src/run.js');
    const { db } = stubDb();
    const out = await runAgent({
      db,
      task: 'coach.converse',
      agent: 'coach',
      system: 'test',
      maxTurns: 3,
      messages: [{ role: 'user', content: 'hi' }],
      recordOnlyTools: ['save_preferred_name', 'update_diagnosis'],
      create: (async (req: { model: string }) => ({
        id: 'm1',
        type: 'message',
        role: 'assistant',
        model: req.model,
        content: [
          { type: 'tool_use', id: 'a', name: 'save_preferred_name', input: { name: 'Anas', say: 'Good to meet you.' } },
          { type: 'tool_use', id: 'b', name: 'update_diagnosis', input: { say: 'Six recruits at once is a lot to watch. Are you on WFG?' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      })) as never,
      tools: [
        { name: 'save_preferred_name', description: 'x', input_schema: { type: 'object' }, run: async () => ({ ok: true }) },
        { name: 'update_diagnosis', description: 'x', input_schema: { type: 'object' }, run: async () => ({ ok: true }) },
      ],
    });
    expect(out.text).toBe('Six recruits at once is a lot to watch. Are you on WFG?');
  });
});

describe('the client\'s conversation: the reply is the notes, not the name', () => {
  it('of a name saved and notes taken in one turn, the notes are what she says', async () => {
    const { runAgent } = await import('../packages/agents/src/run.js');
    const { db } = stubDb();
    const out = await runAgent({
      db,
      task: 'coach.converse',
      agent: 'coach',
      system: 'test',
      maxTurns: 2,
      messages: [{ role: 'user', content: 'hi' }],
      recordOnlyTools: ['update_diagnosis', 'save_preferred_name'],
      create: (async (req: { model: string }) => ({
        id: 'm',
        type: 'message',
        role: 'assistant',
        model: req.model,
        content: [
          { type: 'tool_use', id: 'b', name: 'update_diagnosis', input: { say: 'Follow-up dies when it depends on memory. How many go quiet?' } },
          { type: 'tool_use', id: 'a', name: 'save_preferred_name', input: { name: 'Mona', say: 'Got it — Mona it is.' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      })) as never,
      tools: [
        { name: 'update_diagnosis', description: 'x', input_schema: { type: 'object' }, run: async () => ({ ok: true }) },
        { name: 'save_preferred_name', description: 'x', input_schema: { type: 'object' }, run: async () => ({ ok: true }) },
      ],
    });
    expect(out.text).toMatch(/^Follow-up dies/);
  });
});
