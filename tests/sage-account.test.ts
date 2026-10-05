import { describe, expect, it } from 'vitest';
import { DiagnosisDraft, accountNote, coachSystemPrompt, coachTools, type CoachAccount } from '../packages/agents/src/coach.js';
import { cleanProfile } from '../packages/web/server/profile.js';

/**
 * Sage as a coach with memory (the coach brief, Oct 2026).
 *
 * The sign-up profile is read before her first word, the names are asked once
 * and remembered, earlier conversations carry over, and she never collects a
 * phone, an email or a legal name.
 */
const account = (over: Partial<CoachAccount['profile']> = {}, earlier: CoachAccount['earlier'] = []): CoachAccount & { saved: unknown[] } => {
  const saved: unknown[] = [];
  return {
    saved,
    profile: { statesLicensed: [], ...over },
    earlier,
    handoffs: [],
    save: async (patch) => {
      saved.push(patch);
    },
  };
};

describe('what Sage is told about the agent', () => {
  it('a first conversation: no name yet, so she asks once', () => {
    const note = accountNote(account());
    expect(note).toMatch(/do not know what to call them/);
    expect(note).toMatch(/first conversation/);
  });

  it('the sign-up profile is read-only and never asked again', () => {
    const note = accountNote(account({ preferredName: 'Marcus', isWfg: true, contractLevel: 'SMD', statesLicensed: ['TX', 'OK'], buildingTeam: true, teamSize: 9 }));
    expect(note).toMatch(/called Marcus/);
    expect(note).toMatch(/never ask/);
    expect(note).toMatch(/contract level SMD/);
    expect(note).toMatch(/licensed in TX, OK/);
    expect(note).toMatch(/9 people/);
  });

  it('not on WFG: stay general', () => {
    expect(accountNote(account({ isWfg: false, agency: 'Primerica' }))).toMatch(/no WFG specifics/);
  });

  it('picks up from the last conversation', () => {
    const note = accountNote(
      account({ preferredName: 'Marcus' }, [{ at: '2026-09-28T10:00:00Z', turns: [{ role: 'user', content: 'My recruits keep going quiet after week two.' }] }]),
    );
    expect(note).toMatch(/talked before/);
    expect(note).toMatch(/recruits keep going quiet/);
  });

  it('the workflow display name is asked only at the first handoff', () => {
    expect(accountNote(account())).toMatch(/only when you are about to hand off/);
    expect(accountNote(account({ workflowDisplayName: 'Marcus Reed' }))).toMatch(/"Marcus Reed". Do not ask again/);
  });
});

describe('the names are saved once', () => {
  it('save_workflow_display_name writes to the account; there is no tool for the preferred name', async () => {
    const acc = account();
    expect(coachTools(new DiagnosisDraft(), undefined, ['Call me Marcus'], acc, 'What should I call you?').map((t) => t.name)).not.toContain('save_preferred_name');
    await acc.save({ preferredName: 'Marcus' });
    acc.profile.preferredName = 'Marcus';
    const asWorkflow = coachTools(new DiagnosisDraft(), undefined, ['Marcus Reed'], acc, 'Your first name or your full formal name?');
    await asWorkflow.find((t) => t.name === 'save_workflow_display_name')!.run({ name: 'Marcus Reed' });
    expect(acc.saved).toEqual([{ preferredName: 'Marcus' }, { workflowDisplayName: 'Marcus Reed' }]);
    expect(acc.profile.preferredName).toBe('Marcus');
  });

  it('without an account there is nothing to save to', () => {
    const names = coachTools(new DiagnosisDraft()).map((t) => t.name);
    expect(names).not.toContain('save_preferred_name');
  });
});

describe('the handoff carries a brief', () => {
  it('the brief and the display name go to the Builder on the diagnosis', async () => {
    const draft = new DiagnosisDraft();
    const tools = coachTools(draft, undefined, [], account({ workflowDisplayName: 'Marcus' }));
    await tools.find((t) => t.name === 'complete_diagnosis')!.run({
      problem: 'Recruits go quiet after week two',
      fix: 'A check-in sequence for new recruits',
      urgency: 'high',
    });
    const handoff = (draft.get() as { handoff?: { displayName?: string; brief?: { problem: string; fix: string } } }).handoff;
    expect(handoff?.displayName).toBe('Marcus');
    expect(handoff?.brief?.fix).toMatch(/check-in/);
  });

  it('a handoff is not refused for want of contact details — the Builder collects them', () => {
    const draft = new DiagnosisDraft();
    draft.merge({ leadFlow: { sources: ['referrals'] } });
    expect(draft.factsCheck().ok).toBe(true);
  });
});

describe('the prompt is the coach brief', () => {
  const prompt = coachSystemPrompt('text').replace(/\s+/g, ' ');
  it('lets them lead, never collects contact details, and follows the knowledge statuses', () => {
    expect(prompt).toMatch(/This is not a checklist/);
    // The client's own words, unchanged.
    expect(prompt).toMatch(/You do not ask for, store, or confirm a phone number, an email address, or a\s+formal legal name/);
    expect(prompt).toMatch(/Pending interview entries/);
    expect(prompt).toMatch(/Never quote a commission schedule percentage/);
    expect(prompt).toMatch(/say you are an AI/);
  });
});

describe('the sign-up profile form is checked, not trusted', () => {
  it('keeps what is valid and drops what is not', () => {
    const out = cleanProfile({
      preferredName: '  Marcus  ',
      isWfg: 'yes',
      statesLicensed: 'tx, ok, Texas, LA',
      buildingTeam: 'yes',
      teamSize: '9',
      phone: '713-555-0148',
    });
    expect(out).toEqual({ preferredName: 'Marcus', isWfg: true, statesLicensed: ['TX', 'OK', 'LA'], buildingTeam: true, teamSize: 9 });
    expect('phone' in out).toBe(false);
  });
});

describe('a name, once known, is not saved every turn', () => {
  it('the workflow name is saved only when they have just said it', async () => {
    const known = account({ preferredName: 'Anas', workflowDisplayName: 'Anas' });
    const tool = (said: string[]) =>
      coachTools(new DiagnosisDraft(), undefined, said, known).find((t) => t.name === 'save_workflow_display_name')!;
    expect(coachTools(new DiagnosisDraft(), undefined, ['x'], known).map((t) => t.name)).not.toContain('save_preferred_name');
    await tool(['My recruits go quiet after two weeks.']).run({ name: 'Recruits' });
    expect(known.profile.workflowDisplayName).toBe('Anas');
    await tool(['Sign them as Anas Baloch please']).run({ name: 'Anas Baloch' });
    expect(known.profile.workflowDisplayName).toBe('Anas Baloch');
  });

  it('the tool list is the same on every turn, so the prompt cache holds', () => {
    const acc = account({ preferredName: 'Anas' });
    const names = (said: string[], asked = '') => coachTools(new DiagnosisDraft(), undefined, said, acc, asked).map((t) => t.name);
    expect(names(['My recruits go quiet.'])).toEqual(names(['Just Anas is fine.'], 'Your first name or your full formal name?'));
  });

  it('a name change is kept by code', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    expect(nameFrom('Actually, call me Anas B.', 'How is the week going?')).toBe('Anas');
  });
});

describe('a blank in the sign-up profile is filled from the conversation, once', () => {
  it('saves whether they are on WFG, and never overwrites what they entered', async () => {
    const acc = account({ preferredName: 'Anas', contractLevel: 'MD' });
    const tool = coachTools(new DiagnosisDraft(), undefined, [], acc).find((t) => t.name === 'save_profile_fact')!;
    expect(tool.description).toMatch(/on WFG/);
    await tool.run({ isWfg: true, country: 'United States', contractLevel: 'SMD', statesLicensed: ['tx', 'Texas'] });
    expect(acc.saved).toEqual([{ isWfg: true, country: 'United States', statesLicensed: ['TX'] }]);
    expect(acc.profile.contractLevel).toBe('MD');
    expect(accountNote(acc)).not.toMatch(/Whether they are on WFG is not known/);
  });

  it('changes nothing once the profile is complete', async () => {
    const full = account({ isWfg: true, country: 'United States', contractLevel: 'SMD', statesLicensed: ['TX'] });
    const tool = coachTools(new DiagnosisDraft(), undefined, [], full).find((t) => t.name === 'save_profile_fact')!;
    await tool.run({ isWfg: false, contractLevel: 'MD' });
    expect(full.saved).toEqual([]);
  });
});

describe('a name given in answer is a name', () => {
  it('a bare answer to "what should I call you?" is kept even when a name is on file', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    const known = account({ preferredName: 'Anas', workflowDisplayName: 'Anas' });
    expect(nameFrom('Hasan bhagola', 'Before we get into anything, what should I call you?')).toBe('Hasan Bhagola');
    expect(accountNote(known)).toMatch(/different name, that one wins/);
  });

  it('a name given on the very turn it is asked for is used in that same reply', async () => {
    const { runCoachTurn } = await import('../packages/agents/src/coach.js');
    const acc = account();
    // No model: the turn fails after the name is kept, which is what is checked.
    await runCoachTurn({ db: undefined as never, orgId: 'x', account: acc }, new DiagnosisDraft(), [
      { role: 'assistant', content: 'Before we get into anything, what should I call you?' },
      { role: 'user', content: 'Hasan bhagola' },
    ]).catch(() => {});
    expect(acc.profile.preferredName).toBe('Hasan Bhagola');
  });
});

describe("the client's conversation (Mona, 5 Oct)", () => {
  const mona = () => account({ preferredName: 'Mona' });
  const offered = (said: string, lastAsked: string) =>
    coachTools(new DiagnosisDraft(), undefined, [said], mona(), lastAsked).map((t) => t.name);

  it('"I\'m just struggling…" and "it\'s just hard…" are not names', () => {
    expect(offered("I'm just struggling a little bit because I'm trying to get leads", 'What is going on in your business?')).not.toContain('save_preferred_name');
    expect(offered("it's just hard to follow up sometimes", 'What is making it hard right now?')).not.toContain('save_preferred_name');
    expect(offered('generating them myself', 'Are you generating them yourself?')).not.toContain('save_preferred_name');
  });

  it('a correction is still a name, kept by code', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    expect(nameFrom('my name is Mona m o n a', 'Nice to meet you, Moana.')).toBe('Mona');
    expect(offered('my name is Mona m o n a', 'Nice to meet you, Moana.')).not.toContain('save_preferred_name');
  });

  it('the name is kept in code, corrections included', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    const asked = "Before we get into anything, what should I call you?";
    expect(nameFrom('hey my name is Moana', asked)).toBe('Moana');
    expect(nameFrom('my name is Mona m o n a', 'Great to meet you, Moana.')).toBe('Mona');
    expect(nameFrom('Hasan bhagola', asked)).toBe('Hasan Bhagola');
    expect(nameFrom("I'm just struggling to get leads", 'What is going on?')).toBeNull();
    expect(nameFrom('generating them myself', 'Are you with WFG?')).toBeNull();
  });

});

describe('how Sage opens', () => {
  it('first hello, in the client\'s words, with no model call', async () => {
    const { runCoachTurn, FIRST_HELLO } = await import('../packages/agents/src/coach.js');
    const out = await runCoachTurn({ db: undefined as never, orgId: 'x', account: account() }, new DiagnosisDraft(), []);
    expect(out.text).toBe(FIRST_HELLO);
    expect(FIRST_HELLO).toMatch(/your business coach, here to guide you through your challenges/);
    expect(FIRST_HELLO).not.toMatch(/Monabright/);
  });

  it('"Got it" never opens two replies in a row', async () => {
    const { freshOpening } = await import('../packages/agents/src/coach.js');
    const history = [{ role: 'assistant', content: 'Got it — Mona it is. What is on your mind?' }];
    expect(freshOpening('Got it — Mona it is. So leads have been tough lately — are you generating them yourself?', history)).toBe(
      'So leads have been tough lately — are you generating them yourself?',
    );
    // "Got it" never opens a reply with something after it.
    expect(freshOpening('Got it, that makes the follow-up the real problem.', [])).toBe('That makes the follow-up the real problem.');
    // Other acknowledgements only go when the last reply opened the same way.
    expect(freshOpening('Great, that makes the follow-up the real problem.', [])).toBe('Great, that makes the follow-up the real problem.');
  });
});
