import { describe, expect, it } from 'vitest';
import { SEQUENCE_TEMPLATES, expandTemplate, speakableBusiness } from '../packages/blocks/src/templates.js';

/**
 * The follow-up library.
 *
 * Every template is checked against the rules a real build broke when the
 * Builder wrote the wording itself: a "last message" followed by another, an
 * owner alert addressed to the lead, a first text with no opt-out.
 */

const channels = (t: (typeof SEQUENCE_TEMPLATES)[number]) =>
  (['sms', 'email'] as const).filter((ch) => t[ch]).map((ch) => [ch, t[ch]!] as const);

describe('every template keeps the rules', () => {
  for (const t of SEQUENCE_TEMPLATES) {
    for (const [channel, steps] of channels(t)) {
      const label = `${t.id} (${channel})`;

      it(`${label}: the first text to a contact says who it is from and carries STOP`, () => {
        if (channel !== 'sms') return;
        const first = steps.find((s) => s.audience === 'contact')!;
        expect(first.body).toMatch(/\{\{owner\}\}/);
        // Every first text carries STOP, whoever it is to. A recruit or a
        // client knows the owner, but carriers ask for the opt-out on the
        // first message of every program; seen in a Chrome run, a recruit
        // check-in went out without one.
        expect(first.body).toMatch(/Reply STOP to opt out/);
      });

      it(`${label}: an owner alert is written to the owner, about the contact`, () => {
        for (const step of steps.filter((s) => s.audience === 'owner')) {
          expect(step.body).toMatch(/\{first_name\}/);
          expect(step.body).not.toMatch(/Reply STOP|Hi \{first_name\}|if you need me/i);
        }
      });

      it(`${label}: nothing goes to the contact after a message that says it is the last`, () => {
        const i = steps.findIndex((s) => s.audience === 'contact' && /this is my last|last message from me|leave this (open|with you)|give you some space/i.test(s.body));
        if (i < 0) return;
        expect(steps.slice(i + 1).some((s) => s.audience === 'contact')).toBe(false);
      });

      it(`${label}: no claims about products, tax or health (WFB-RUL-011)`, () => {
        for (const step of steps) {
          expect(step.body).not.toMatch(/\btax|health|guarantee|cheapest|lowest (price|rate)|save \$|\bbest rate/i);
        }
      });

      it(`${label}: texts stay short`, () => {
        if (channel !== 'sms') return;
        for (const step of steps) expect(step.body.length).toBeLessThanOrEqual(200);
      });

      it(`${label}: emails have subjects`, () => {
        if (channel !== 'email') return;
        for (const step of steps.filter((s) => s.audience === 'contact')) expect(step.subject).toBeTruthy();
      });

      it(`${label}: fits sequence.create (1 to 12 steps, gaps under 30 days)`, () => {
        expect(steps.length).toBeGreaterThanOrEqual(1);
        expect(steps.length).toBeLessThanOrEqual(12);
        for (const s of steps) expect(s.waitHours).toBeLessThanOrEqual(24 * 30);
      });
    }
  }
});

describe('filling a template in', () => {
  it('puts in the owner and the business as a person would say it', () => {
    const steps = expandTemplate('new_lead', 'sms', { owner: 'Sara', business: speakableBusiness('Mitchell Life Group LLC') })!;
    expect(steps[0]!.body).toMatch(/^Hi \{first_name\}, it's Sara with Mitchell Life Group\./);
    expect(steps.some((s) => /\{\{/.test(s.body))).toBe(false);
  });

  it('an agent whose business is their own name is named once, not "Charles with Charles"', () => {
    for (const t of SEQUENCE_TEMPLATES) {
      for (const [channel] of channels(t)) {
        for (const step of expandTemplate(t.id, channel, { owner: 'Charles', business: 'Charles' })!) {
          expect(step.body).not.toMatch(/Charles with Charles|Charles\nCharles/);
        }
      }
    }
  });

  it('says so when a template has no version for the channel', () => {
    expect(expandTemplate('nope', 'sms', { owner: 'a', business: 'b' })).toBeNull();
  });
});

describe('the Builder composes from the library', () => {
  const requested = {
    pipelines: [],
    sequences: [{ name: 'New lead follow-up', channel: 'sms' as const, stepCount: 5 }],
    forms: [],
    dashboards: ['Your numbers'],
    modules: [],
    trackTeam: false,
    customFields: [],
  };

  it('a sequence given as a template is built from it, with the owner filled in', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    let accepted: any = null;
    const tool = submitPlanTool((p) => (accepted = p), requested, 'Mitchell Life Group LLC', [], 'Sara Mitchell');
    await tool.run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'notify.enable', input: { phone: '305-555-0142' } },
        { actionId: 'sequence.create', input: { name: 'New lead follow-up', channel: 'sms', template: 'new_lead' } },
        { actionId: 'dashboard.create', input: { name: 'Your numbers', metrics: ['Agent CE Status'] } },
      ],
    });
    const seq = accepted.actions.find((a: any) => a.actionId === 'sequence.create').input;
    expect(seq.template).toBeUndefined();
    expect(seq.steps).toHaveLength(5);
    expect(seq.steps[0].body).toMatch(/it's Sara with Mitchell Life Group/);
    const dash = accepted.actions.find((a: any) => a.actionId === 'dashboard.create').input;
    // Statuses are not numbers; the dashboard tracks counts an agent reports.
    expect(dash.metrics).not.toContain('Agent CE Status');
    expect(dash.metrics).toContain('policies_issued');
  });

  it('an unknown template, on a follow-up whose name points nowhere, is sent back with the list', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const out = (await submitPlanTool(() => {}, requested).run({
      actions: [{ actionId: 'sequence.create', input: { name: 'Holiday card', channel: 'sms', template: 'made_up' } }],
    })) as { accepted: boolean; problems: string[] };
    expect(out.accepted).toBe(false);
    expect(out.problems[0]).toMatch(/new_lead/);
  });
});

describe('owner alerts have somewhere to go', () => {
  it('a plan whose follow-up texts the owner gets notify.enable, from the confirmed phone', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const requested = { pipelines: [], sequences: [{ name: 'F', channel: 'email' as const, stepCount: 5 }], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [] };
    let accepted: any = null;
    await submitPlanTool((p) => (accepted = p), requested, 'Shah Insurance Services', [], 'Priya Shah', '201-555-0177').run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'sequence.create', input: { name: 'F', channel: 'email', template: 'new_lead' } },
      ],
    });
    const notify = accepted.actions.find((a: any) => a.actionId === 'notify.enable');
    expect(notify?.input.phone).toBe('201-555-0177');
  });

  /**
   * Seen on 2026-12-22: a new account, no phone given at sign-up. The new
   * lead follow-up kept its "call them today" alert to the owner, the build
   * refused it for want of notification settings and rolled everything back,
   * and the CRM was built again without any follow-up. Leads were added and
   * nothing was ever sent.
   */
  it('with no phone for the owner, the alert steps are left out and the follow-up still builds', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const { catalog } = await import('../packages/blocks/src/index.js');
    const requested = { pipelines: [], sequences: [{ name: 'New Lead Follow-up', channel: 'sms' as const, stepCount: 5 }], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [] };
    let accepted: any = null;
    const out = (await submitPlanTool((p) => (accepted = p), requested, 'MMMM', [], 'Sara Ibrahim', '').run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'sequence.create', input: { name: 'New Lead Follow-up', channel: 'sms', template: 'new_lead' } },
      ],
    })) as { accepted: boolean; problems?: string[] };
    expect(out.problems).toBeUndefined();
    expect(out.accepted).toBe(true);
    const seq = accepted.actions.find((a: any) => a.actionId === 'sequence.create').input;
    expect(seq.steps.length).toBeGreaterThan(0);
    expect(seq.steps.every((s: any) => s.audience !== 'owner')).toBe(true);
    // The template's own timeline is kept: the alert's wait moves to the next message.
    const full = expandTemplate('new_lead', 'sms', { owner: 'Sara', business: 'MMMM' })!;
    const total = (steps: { waitHours: number }[]) => steps.reduce((h, s) => h + s.waitHours, 0);
    expect(total(seq.steps)).toBe(total(full));
    expect(accepted.actions.some((a: any) => a.actionId === 'notify.enable')).toBe(false);
    // And the plan as a whole still resolves: nothing in it needs settings it lacks.
    expect(catalog.resolve(accepted).ok).toBe(true);
  });
});

describe('a follow-up is built from the template its name points to', () => {
  it('the names a judgement writes find their template', async () => {
    const { templateFor } = await import('../packages/blocks/src/templates.js');
    expect(templateFor('New Lead Follow-Up (Text)', 'sms')).toBe('new_lead');
    expect(templateFor('New Lead Follow-Up (Email)', 'email')).toBe('new_lead');
    expect(templateFor('No-Show Recovery', 'sms')).toBe('no_show');
    expect(templateFor('Post-Issue Check-In', 'sms')).toBe('new_client');
    // A BPM guest did not ask about coverage (seen in a Chrome run).
    expect(templateFor('BPM Guest Follow-up', 'sms')).toBe('event_guest');
    expect(templateFor('Post-BPM Check-In', 'sms')).toBe('event_guest');
    expect(templateFor('Recruit Onboarding Workshop', 'sms')).toBe('recruit_onboarding');
    expect(templateFor('Referral Follow-Up', 'sms')).toBe('warm_referral');
    expect(templateFor('Holiday card', 'sms')).toBeNull();
  });

  it('steps the Builder wrote itself give way to the tested template', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const requested = { pipelines: [], sequences: [{ name: 'No-Show Recovery', channel: 'sms' as const, stepCount: 3 }], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [] };
    let accepted: any = null;
    const out = (await submitPlanTool((p) => (accepted = p), requested, 'Reed Financial Group LLC', [], 'Marcus Reed', '713-555-0148', '', '', ['New', 'No Show']).run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'sequence.create', input: { name: 'No-Show Recovery', channel: 'sms', template: 'custom', steps: [{ body: 'hi' }] } },
      ],
    })) as { accepted: boolean };
    expect(out.accepted).toBe(true);
    const seq = accepted.actions.find((a: any) => a.actionId === 'sequence.create').input;
    expect(seq.steps[0].body).toMatch(/Marcus/);
    expect(seq.steps.every((s: any) => typeof s.waitHours === 'number')).toBe(true);
    // And it starts when someone is marked a no-show, not on every new lead.
    const trigger = accepted.actions.find((a: any) => a.actionId === 'trigger.create').input;
    expect(trigger).toMatchObject({ kind: 'stage_change', onStage: 'No Show', sequenceName: 'No-Show Recovery' });
  });

  it('a follow-up for a moment with no stage to start on goes back with the stages to choose from', async () => {
    const { submitPlanTool } = await import('../packages/agents/src/builder.js');
    const requested = { pipelines: [], sequences: [{ name: 'Client Check-In', channel: 'sms' as const, stepCount: 2 }], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [] };
    const out = (await submitPlanTool(() => {}, requested, 'Reed Financial Group LLC', [], 'Marcus Reed', '713-555-0148', '', '', ['New Guest', 'Contacted']).run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'sequence.create', input: { name: 'Client Check-In', channel: 'sms', template: 'new_client' } },
      ],
    })) as { accepted: boolean; problems: string[] };
    expect(out.accepted).toBe(false);
    expect(out.problems.join(' ')).toMatch(/policy is issued[\s\S]*New Guest, Contacted/);
  });
});

describe('a dashboard asks for each number once', () => {
  it('a target on a count replaces the metric that counts the same thing', async () => {
    const { dashboardMetrics } = await import('../packages/agents/src/builder.js');
    const out = dashboardMetrics(['policies_monthly', 'team_premium'], true);
    expect(out).toContain('policies_monthly');
    expect(out).not.toContain('policies_issued');
    expect(out.filter((m) => m === 'team_premium')).toHaveLength(1);
    expect(out).toContain('active_agents');
  });
});

describe("a trigger runs on the business's own clock", () => {
  it('a Texas business gets Central time on its triggers and owner alerts', async () => {
    const { submitPlanTool, timezoneFor } = await import('../packages/agents/src/builder.js');
    expect(timezoneFor('TX')).toBe('America/Chicago');
    expect(timezoneFor('ca')).toBe('America/Los_Angeles');
    expect(timezoneFor('')).toBe('America/New_York');
    const requested = { pipelines: [], sequences: [{ name: 'New Recruit Check-In', channel: 'sms' as const, stepCount: 4 }], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [{ key: 'recruit_date', label: 'Recruit Date', kind: 'date' as const, options: [] }] };
    let accepted: any = null;
    await submitPlanTool((p) => (accepted = p), requested, 'Anas Test Financial LLC', [], 'Anas', '832-555-0199', 'Anas', 'TX').run({
      actions: [
        { actionId: 'consent.enable', input: {} },
        { actionId: 'field.define', input: { key: 'recruit_date', label: 'Recruit Date', kind: 'date' } },
        { actionId: 'sequence.create', input: { name: 'New Recruit Check-In', channel: 'sms', template: 'recruit_onboarding' } },
        { actionId: 'trigger.create', input: { name: 'Check-in', kind: 'date_field', sourceField: 'recruit_date', sequenceName: 'New Recruit Check-In' } },
      ],
    });
    const trigger = accepted?.actions.find((a: any) => a.actionId === 'trigger.create');
    expect(trigger?.input.timezone).toBe('America/Chicago');
    const notify = accepted?.actions.find((a: any) => a.actionId === 'notify.enable');
    expect(notify?.input.timezone).toBe('America/Chicago');
  });
});
