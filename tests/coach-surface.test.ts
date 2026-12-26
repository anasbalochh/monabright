import { describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';
import { demoApply } from '../packages/web/server/demo-build.js';

/**
 * The Coach surface, end to end.
 *
 * Runs the whole flow the owner walks through — greeting, interview,
 * Diagnosis, correction, plan, build — against the real contracts. Demo mode
 * needs no API key and no database, so this runs anywhere, including CI.
 *
 * What it is actually protecting is the seam: the scripted interview and the
 * real Coach both write into the same DiagnosisDraft, so if the Diagnosis
 * schema changes and this file goes red, the live Coach was about to break
 * too.
 */

// In the order the interview now asks: who you are, how you work, what is
// costing you money, and only then the registration paperwork.
const ANSWERS = [
  'Tunde Adeyemi',
  'six years writing, level 85%',
  'licensed in TX, OK and LA',
  'mostly IUL, some final expense',
  'yes, 4 agents under me',
  'mostly bought leads from a vendor, about 25 a week, plus referrals',
  'I call twice, maybe text once, and then honestly they just sit there',
  'a spreadsheet and my phone',
  'both text and email, and yes I book appointments',
  'write 150 more cases',
  'CE is due soon, next month I think',
  'Adeyemi Financial Services',
  'sole proprietor, just me',
  'tunde@adeyemifin.com, 214-555-0138',
  '4820 Preston Rd, Plano, TX 75024',
  'no, I do not have a website',
];

const CONSENT =
  'By providing your mobile number you agree to receive text messages. Message frequency ' +
  'varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. ' +
  'Your information will never be shared or sold.';

async function call(method: string, path: string, body?: unknown) {
  const reply = await handle(method, path, body ?? null);
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply.body as any;
}

/** Walks a full interview and returns the finished session view. */
async function interview() {
  const started = await call('POST', '/api/sessions', {});
  let view = started;
  for (const answer of ANSWERS) {
    view = await call('POST', `/api/sessions/${started.id}/turn`, { message: answer });
  }
  return { id: started.id as string, view };
}

describe('the Coach surface', () => {
  it('falls back to demo mode when the keys are absent', async () => {
    const health = await call('GET', '/api/health');
    // The suite has no ANTHROPIC_API_KEY, so this must be demo. If it ever
    // reports live in CI, something is reading a real key it should not have.
    expect(health.mode).toBe('demo');
  });

  it('opens by introducing herself and asking your name', async () => {
    const started = await call('POST', '/api/sessions', {});
    expect(started.history).toHaveLength(1);
    expect(started.history[0].content).toMatch(/what should I call you/i);
    // The paperwork question is real, but it is not how you meet someone.
    expect(started.history[0].content).not.toMatch(/tax records/i);
  });

  it('turns a conversation into a schema-valid Diagnosis', async () => {
    const { view } = await interview();
    expect(view.complete).toBe(true);
    expect(view.missing).toEqual([]);
  });

  it('captures the legal name verbatim', async () => {
    const { view } = await interview();
    expect(view.draft.business.legalName).toBe('Adeyemi Financial Services');
    expect(view.draft.confidence['business.legalName']).toBe('high');
  });

  it('does not read the "in" of "licensed in TX" as Indiana', async () => {
    const { view } = await interview();
    expect(view.draft.practice.statesLicensed).toEqual(['TX', 'OK', 'LA']);
  });

  it('explains the sole proprietor ceiling instead of quietly working around it', async () => {
    const { view } = await interview();
    const said = view.history.map((t: any) => t.content).join('\n');
    expect(said).toMatch(/3,000 message segments/);
  });

  it('flags what it never heard rather than filling it in', async () => {
    const { view } = await interview();
    expect(view.draft.business.website).toBeUndefined();
    expect(view.needsConfirmation).toContain('business.website');
  });

  it('refuses a correction that breaks the contract', async () => {
    const { id, view } = await interview();
    const result = await call('POST', `/api/sessions/${id}/diagnosis`, {
      diagnosis: { ...view.draft, business: { ...view.draft.business, state: 'TEXAS', email: 'nope' } },
    });
    expect(result.ok).toBe(false);
    expect(result.problems.join(' ')).toMatch(/state as two letters/);
    expect(result.problems.join(' ')).toMatch(/your email address/);
  });

  it('plans a build the catalog accepts, with consent ordered before anything that sends', async () => {
    const { id, view } = await interview();
    await call('POST', `/api/sessions/${id}/diagnosis`, { diagnosis: view.draft });
    const planned = await call('POST', `/api/sessions/${id}/plan`, {});

    expect(planned.ok).toBe(true);
    // What was asked for is the numbered plan; consent is shown apart, as
    // what is switched on so the texts can go out. The executor still runs
    // it first (see the ordering tests in the blocks suite).
    expect(planned.plan.some((l: string) => /Privacy Policy/i.test(l))).toBe(false);
    expect(planned.planSupport.some((l: string) => /Privacy Policy/i.test(l))).toBe(true);
    expect(planned.plan.some((l: string) => /lead capture form/i.test(l))).toBe(true);
    expect(planned.plan.some((l: string) => /follow-up called/i.test(l))).toBe(true);
  });

  it('builds what the plan said it would', async () => {
    const { id, view } = await interview();
    await call('POST', `/api/sessions/${id}/diagnosis`, { diagnosis: view.draft });
    await call('POST', `/api/sessions/${id}/plan`, {});
    const built = await call('POST', `/api/sessions/${id}/build`, {});

    expect(built.ok).toBe(true);
    const created = Object.fromEntries(built.built.created.map((c: any) => [c.table, c.count]));
    expect(created.pipelines).toBe(1);
    expect(created.stages).toBe(5);
    expect(created.sequences).toBe(1);
    // Five messages to the lead, then the nudge to the owner. The build
    // library ends nearly every pattern with that last step — a sequence whose
    // final act is a fourth text to someone who ignored three has not
    // finished, it has run out.
    expect(created.sequence_steps).toBe(6);
    expect(created.notification_settings).toBe(1);
  });
});

describe('the sending ceiling', () => {
  it('refuses an oversized sequence rather than provisioning one that cannot send', async () => {
    const result = await demoApply('11111111-1111-4111-8111-111111111111', 'sole_proprietor', {
      actions: [
        { actionId: 'consent.enable', input: { marketingText: CONSENT, transactionalText: CONSENT } },
        {
          actionId: 'sequence.create',
          input: {
            name: 'Too much',
            channel: 'sms',
            steps: Array.from({ length: 10 }, () => ({ waitHours: 24, body: 'x'.repeat(300) })),
            expectedContactsPerDay: 400,
          },
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.failedAt?.actionId).toBe('sequence.create');
    // The refusal has to tell the owner what to change, not just say no.
    expect(result.failedAt?.error).toMatch(/3000/);
    expect(result.failedAt?.error).toMatch(/EIN/);
  });

  it('rolls back what it already created when a step fails', async () => {
    const result = await demoApply('11111111-1111-4111-8111-111111111111', 'sole_proprietor', {
      actions: [
        { actionId: 'consent.enable', input: { marketingText: CONSENT, transactionalText: CONSENT } },
        { actionId: 'pipeline.create', input: { name: 'New leads', stages: ['New', 'Placed'] } },
        {
          actionId: 'sequence.create',
          input: {
            name: 'Too much',
            channel: 'sms',
            steps: Array.from({ length: 10 }, () => ({ waitHours: 24, body: 'x'.repeat(300) })),
            expectedContactsPerDay: 400,
          },
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.effects).toEqual([]);
  });

  it('never publishes consent text missing a clause — and never fails a build over it', async () => {
    // It used to refuse, and in production that failed the whole build at its
    // first step because a model left out "message frequency". Now the wording
    // is replaced with the compliant version code writes.
    const result = await demoApply('11111111-1111-4111-8111-111111111111', 'sole_proprietor', {
      actions: [
        {
          actionId: 'consent.enable',
          input: {
            marketingText: 'We will text you sometimes about your policy and appointments.',
            transactionalText: 'We will text you sometimes about your policy and appointments.',
          },
        },
      ],
    });

    expect(result.ok).toBe(true);
    const { withCompliantWording } = await import('../packages/blocks/src/actions.js');
    const { missingSmsClauses } = await import('../packages/shared/src/messaging.js');
    const published = withCompliantWording(
      { marketingText: 'We will text you sometimes.', transactionalText: 'We will text you sometimes.' },
      'Anas Insurance',
    );
    expect(missingSmsClauses(`${published.marketingText}\n${published.transactionalText}`)).toEqual([]);
    expect(published.marketingText).toMatch(/Anas Insurance/);
  });

  it('and wording that is already complete is kept as written', async () => {
    const { withCompliantWording } = await import('../packages/blocks/src/actions.js');
    const own =
      'Texts from Anas about coverage. Message frequency varies. Message and data rates may apply. ' +
      'Reply STOP to opt out, HELP for help. We do not share your number.';
    expect(withCompliantWording({ marketingText: own, transactionalText: own }, 'X').marketingText).toBe(own);
  });
});
