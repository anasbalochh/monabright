import { describe, expect, it } from 'vitest';
import { DiagnosisDraft, updatePatchSchema } from '../packages/agents/src/coach.js';
import { Diagnosis } from '../packages/shared/src/diagnosis.js';
import { GREETING, scriptedTurn } from '../packages/web/server/coach-scripted.js';

/**
 * The interview, as a conversation rather than a form.
 *
 * Three things are under test. The order — it opens by asking a person their
 * name, and the registration paperwork comes last. The coverage — everything
 * the Builder acts on has to be asked, because the Builder never reads this
 * conversation. And the honesty — a question does not advance until it has
 * been answered, because guessing is how "about 60 a month" became "258", and
 * "umm" became a legal business name.
 */

/** Drives the interview, returning what Sage said and where she now is. */
function run(script: string[]) {
  const draft = new DiagnosisDraft();
  let step = 0;
  let attempt = 0;
  const said: string[] = [];

  for (const answer of script) {
    const turn = scriptedTurn(step, attempt, answer, draft);
    step = turn.nextStep;
    attempt = turn.nextAttempt;
    said.push(turn.reply);
  }
  return { draft: draft.get() as any, step, attempt, said, last: said[said.length - 1] ?? '' };
}

/** Clean answers, in the order the interview asks for them. */
const A = {
  name: 'Jane Doe',
  experience: 'Three years, 65%',
  states: 'IL and MO',
  products: 'mostly IUL and some term',
  team: 'two agents under me',
  leads: 'Bought leads, about 60 a month',
  followUp: 'Honestly nothing happens after the first call',
  tools: 'just a spreadsheet',
  channels: 'both text and email, and yes I book appointments',
  goal: 'write 100 more cases',
  ce: 'due in about three months',
  legalName: 'Jane Doe Insurance',
  entity: 'sole proprietor',
  contact: 'jane@example.com, +15551234567',
  address: '120 Market Street, Springfield, IL 62704',
  website: 'no website',
};

const ORDER = [
  A.name, A.experience, A.states, A.products, A.team, A.leads, A.followUp,
  A.tools, A.channels, A.goal, A.ce, A.legalName, A.entity, A.contact,
  A.address, A.website,
];

/** Everything up to but not including question `n`. */
const before = (n: number) => ORDER.slice(0, n);

describe('it opens like a person, not a form', () => {
  it('greets and asks for a name first', () => {
    expect(GREETING).toMatch(/what should I call you/i);
    expect(GREETING).not.toMatch(/tax records/i);
  });

  it('uses the name it was given', () => {
    const { last, draft } = run([A.name]);
    expect(draft.business.contactName).toBe('Jane Doe');
    expect(last).toMatch(/good to meet you, Jane/i);
  });

  it('strips the throat-clearing off a name', () => {
    expect(run(["I'm Jane"]).draft.business.contactName).toBe('Jane');
    expect(run(['my name is Jane Doe']).draft.business.contactName).toBe('Jane Doe');
  });

  it('leaves the tax-records question until after the useful half', () => {
    const beforePaperwork = run(before(11));
    expect(beforePaperwork.last).toMatch(/tax records/i);
    expect(beforePaperwork.last).toMatch(/Jane/);
  });
});

describe('it asks for everything the Builder acts on', () => {
  it('captures what they sell, because it changes how follow-up is written', () => {
    const { draft } = run(before(4));
    expect(draft.practice.productsSold).toEqual(['IUL', 'Term']);
  });

  it('notices IUL needs more touches', () => {
    expect(run(before(4)).last).toMatch(/several touches/i);
  });

  it('captures what they use today, so migration is known', () => {
    const { draft } = run(before(8));
    expect(draft.operations.currentTools).toEqual(['Spreadsheet']);
  });

  it('treats "nothing" as a real answer about tooling', () => {
    const { draft, last } = run([...before(7), 'nothing really, it is all in my head']);
    expect(draft.operations.currentTools).toEqual(['Nothing']);
    expect(last).toMatch(/nothing to migrate/i);
  });

  it('captures which channels to build on, and never invents one', () => {
    const both = run(before(9));
    expect(both.draft.operations.channels).toEqual(['sms', 'email']);

    const smsOnly = run([...before(8), 'just text please, no email']);
    expect(smsOnly.draft.operations.channels).toEqual(['sms']);
  });

  it('flags the appointment answer as assumed when it was not addressed', () => {
    const { draft } = run([...before(8), 'text only']);
    expect(draft.confidence['operations.booksAppointments']).toBe('assumed');
  });

  it('records a target only when the owner gave a number', () => {
    const withNumber = run(before(10));
    expect(withNumber.draft.goals.targets[0]).toMatchObject({ target: 100, origin: 'agent' });

    // The dashboard needs a target, but an invented one is worse than none.
    const noNumber = run([...before(9), 'just a better year than last one']);
    expect(noNumber.draft.goals.targets ?? []).toHaveLength(0);
    expect(noNumber.draft.goals.twelveMonths).toBe('just a better year than last one');
  });
});

describe('she does not move on until she understands', () => {
  it('refuses a hesitation as a name and asks again', () => {
    const { step, last } = run(['umm']);
    expect(step).toBe(0);
    expect(last).toMatch(/first name/i);
  });

  it('refuses a hesitation as a business name', () => {
    const { step, last } = run([...before(11), 'umm']);
    expect(step).toBe(11);
    expect(last).toMatch(/business name/i);
  });

  it('will not accept a description of the business as its entity type', () => {
    const { step, last } = run([...before(12), 'I sell life insurance']);
    expect(step).toBe(12);
    expect(last).toMatch(/sole proprietorship, LLC, corporation, or partnership/i);
  });

  it('records the legal name exactly as typed, with no tidying', () => {
    expect(run([...before(11), 'jane doe INSURANCE llc']).draft.business.legalName).toBe(
      'jane doe INSURANCE llc',
    );
  });

  it('asks again when the product answer names no product', () => {
    const { step, last } = run([...before(3), 'whatever pays best']);
    expect(step).toBe(3);
    expect(last).toMatch(/term, IUL, final expense/i);
  });
});

describe('she asks only for the part that is missing', () => {
  it('keeps the email and asks for the mobile', () => {
    const { last, draft } = run([...before(13), 'jane@example.com']);
    expect(draft.business.email).toBe('jane@example.com');
    expect(last).toMatch(/mobile/i);
    expect(last).not.toMatch(/an email/i);
  });

  it('does not re-ask for a state given on an earlier turn', () => {
    const afterCity = run([...before(14), 'Springfield IL']);
    expect(afterCity.last).toMatch(/ZIP/i);
    expect(afterCity.last).not.toMatch(/which state/i);

    const afterZip = run([...before(14), 'Springfield IL', '62704, 120 Market Street']);
    expect(afterZip.draft.business).toMatchObject({
      city: 'Springfield',
      state: 'IL',
      postalCode: '62704',
      addressLine1: '120 Market Street',
    });
  });
});

describe('she gives up gracefully instead of trapping you', () => {
  it('concedes after two re-asks and moves on', () => {
    const { step, last } = run(['umm', 'umm', 'umm']);
    expect(step).toBe(1);
    expect(last).toMatch(/summary/i);
  });

  it('does not invent a legal name it never heard', () => {
    const { draft } = run([...before(11), 'umm', 'umm', 'umm']);
    expect(draft.business?.legalName).toBeUndefined();
    expect(draft.confidence['business.legalName']).toBe('missing');
  });

  it('flags a conceded entity type as assumed, not heard', () => {
    const { draft } = run([...before(12), 'umm', 'umm', 'umm']);
    expect(draft.business.entityType).toBe('sole_proprietor');
    expect(draft.confidence['business.entityType']).toBe('assumed');
  });
});

describe('units are read, not guessed', () => {
  it('reads "60 a month" as 60 a month', () => {
    // The regression: the question asks per week, so this used to be
    // multiplied by 4.3 and shown as 258.
    const { draft } = run([...before(5), 'Bought leads, about 60 a month']);
    expect(draft.leadFlow.monthlyVolume).toBe(60);
    expect(draft.confidence['leadFlow.monthlyVolume']).toBe('high');
  });

  it('converts a weekly figure to monthly', () => {
    expect(run([...before(5), 'Bought leads, 60 a week']).draft.leadFlow.monthlyVolume).toBe(258);
  });

  it('marks the volume assumed when no unit was said', () => {
    expect(
      run([...before(5), 'Bought leads, about 60']).draft.confidence['leadFlow.monthlyVolume'],
    ).toBe('assumed');
  });

  it('understands numbers written as words', () => {
    // "Two agents under me" used to read as no answer at all, and loop.
    expect(run([...before(4), 'two agents under me']).draft.practice.teamSize).toBe(2);
    expect(run([...before(4), 'a couple of agents']).draft.practice.teamSize).toBe(2);
    expect(run([...before(4), 'just me']).draft.practice.teamSize).toBe(0);
  });
});

describe('"nothing" is an answer, not an absence', () => {
  it('accepts "nothing happens" as the useful answer it is', () => {
    const { step, draft } = run([...before(6), 'Honestly nothing happens after that']);
    expect(step).toBe(7);
    // The area is a fixed vocabulary now, not prose, because REMEDIES reads it
    // to decide what has to be built for this problem.
    expect(draft.painPoints?.[0]?.area).toBe('lead_followup');
  });

  it('still refuses an empty shrug', () => {
    const { step, last } = run([...before(6), 'idk']);
    expect(step).toBe(6);
    expect(last).toMatch(/what happens/i);
  });
});

describe('the whole interview', () => {
  it('finishes, and everything it recorded came from an answer', () => {
    const { draft, said } = run(ORDER);
    expect(said[said.length - 1]).toMatch(/summary/i);
    expect(draft.business).toMatchObject({
      contactName: 'Jane Doe',
      legalName: 'Jane Doe Insurance',
      entityType: 'sole_proprietor',
      email: 'jane@example.com',
      city: 'Springfield',
      state: 'IL',
    });
    expect(draft.practice).toMatchObject({
      teamSize: 2,
      statesLicensed: ['IL', 'MO'],
      productsSold: ['IUL', 'Term'],
    });
    expect(draft.operations).toMatchObject({ channels: ['sms', 'email'] });
    expect(draft.leadFlow.monthlyVolume).toBe(60);
    expect(draft.goals.targets).toHaveLength(1);
  });

  it('asks sixteen questions, one at a time', () => {
    expect(run(ORDER).step).toBe(16);
  });
});

describe('everything the Coach is asked to collect can actually be recorded', () => {
  /**
   * update_diagnosis validates with a strict schema, which rejects a patch
   * WHOLE when it names a section the schema does not list.
   *
   * `operations` and `goals` were missing for months. Two of the six sections
   * the prompt asks Sage to cover could not be written at all, and — worse,
   * because it was silent — a turn that recorded one of them alongside the
   * agent's name lost the name too. The symptom was "she never writes down
   * what I told her", which reads as a prompt problem and is not one.
   */
  it('accepts every section the Diagnosis contract has', () => {
    const patch = updatePatchSchema();
    const recordable = new Set(Object.keys(patch.shape));

    // version and transcriptRef are set by the system, never by the Coach.
    // recommendation and requested are written by the judgement pass, which
    // decides what gets built; the conversation writing them too was wasted
    // output and a common cause of rejected patches.
    const owned = Object.keys(Diagnosis.shape).filter(
      // business is the Workflow Builder's: Sage never collects a legal name,
      // an email or a phone. handoff is written by the handoff itself.
      (k) => !['version', 'transcriptRef', 'recommendation', 'requested', 'business', 'handoff'].includes(k),
    );

    const unrecordable = owned.filter((k) => !recordable.has(k));
    expect(
      unrecordable,
      `Diagnosis has ${unrecordable.join(', ')} but update_diagnosis cannot write ${unrecordable.length === 1 ? 'it' : 'them'}`,
    ).toEqual([]);
  });

  it('rejects a section that does not exist, rather than writing it nowhere', () => {
    expect(updatePatchSchema().safeParse({ nonsense: { a: 1 } }).success).toBe(false);
  });

  it('takes the two sections that used to be impossible', () => {
    const patch = updatePatchSchema();
    expect(patch.safeParse({ operations: { currentTools: ['a spreadsheet'] } }).success).toBe(true);
    expect(patch.safeParse({ goals: { twelveMonths: 'write 150 cases' } }).success).toBe(true);
  });

  it('keeps a whole batched turn together', () => {
    // The shape of a real turn: a name, a tool, a goal and their confidences.
    // Before the fix this failed as a unit and the name went with it.
    const patch = updatePatchSchema();
    const result = patch.safeParse({
      practice: { yearsWriting: 6 },
      operations: { currentTools: ['spreadsheet'] },
      goals: { twelveMonths: 'write 150 cases' },
      confidence: { 'practice.yearsWriting': 'high' },
    });
    expect(result.success).toBe(true);
  });
});

describe('the model is told the real field names', () => {
  /**
   * The patch schema IS the description of the Diagnosis that the Coach sees —
   * it becomes the tool's JSON schema and there is no other source.
   *
   * Every section used to be `z.record(z.string(), z.unknown())`, which accepts
   * any key at all. Recorded from a live call, the Coach wrote `practice.name`,
   * `business.agentName`, `leadFlow.volumePerWeek` and painPoints as bare
   * strings. All of it validated. None of it was ever read.
   */
  const patch = () => updatePatchSchema();

  it('rejects the invented names a live call actually produced', () => {
    const invented = [
      { practice: { name: 'Marcus Hill' } },
      { business: { agentName: 'Marcus Hill' } },
      { business: { mainProducts: 'IUL' } },
      { leadFlow: { volumePerWeek: 728 } },
      { operations: { recruitingApproach: 'call twice' } },
    ];
    for (const p of invented) {
      expect(patch().safeParse(p).success, `${JSON.stringify(p)} should be refused`).toBe(false);
    }
  });

  it('accepts the real names for the same facts', () => {
    // Contact details are not Sage's to record — the Builder collects them.
    expect(patch().safeParse({ business: { contactName: 'Marcus Hill' } }).success).toBe(false);
    expect(patch().safeParse({ practice: { yearsWriting: 6, contractLevel: '85' } }).success).toBe(true);
    expect(patch().safeParse({ leadFlow: { monthlyVolume: 100 } }).success).toBe(true);
    expect(patch().safeParse({ operations: { currentTools: ['spreadsheet'] } }).success).toBe(true);
  });

  it('has somewhere to put how long they have been writing', () => {
    // Asked for in the prompt, and for months there was no field for it.
    expect(Diagnosis.shape.practice.shape.yearsWriting).toBeDefined();
    expect(patch().safeParse({ practice: { yearsWriting: 6 } }).success).toBe(true);
  });

  it('refuses a pain point written as a sentence instead of a diagnosis', () => {
    // A bare string carries no area and no severity, so REMEDIES cannot read it
    // and the build cannot answer it.
    expect(patch().safeParse({ painPoints: ['Downline agents not staying active'] }).success).toBe(
      false,
    );
    expect(
      patch().safeParse({
        painPoints: [{ area: 'team_tracking', evidence: 'they go quiet', ownerSeverity: 4 }],
      }).success,
    ).toBe(true);
  });

  it('lets a turn record only the part it knows', () => {
    // teamSize is required on Practice; a patch must not have to invent it.
    expect(patch().safeParse({ practice: { contractLevel: '85' } }).success).toBe(true);
  });
});
