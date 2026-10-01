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
  it('save_preferred_name and save_workflow_display_name write to the account', async () => {
    const acc = account();
    const tools = coachTools(new DiagnosisDraft(), undefined, [], acc);
    await tools.find((t) => t.name === 'save_preferred_name')!.run({ name: '  Marcus ' });
    await tools.find((t) => t.name === 'save_workflow_display_name')!.run({ name: 'Marcus Reed' });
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
  const prompt = coachSystemPrompt('text');
  it('lets them lead, never collects contact details, and follows the knowledge statuses', () => {
    expect(prompt).toMatch(/This is not a checklist/);
    expect(prompt).toMatch(/You do not ask for, store or confirm a phone number, an email address or a\s+formal legal name/);
    expect(prompt).toMatch(/pending_interview/);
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
  it('the name tools are only offered while the name is unknown, or when the agent talks about it', () => {
    const known = account({ preferredName: 'Anas', workflowDisplayName: 'Anas' });
    const names = (said: string[]) => coachTools(new DiagnosisDraft(), undefined, said, known).map((t) => t.name);
    expect(names(['My recruits go quiet after two weeks.'])).not.toContain('save_preferred_name');
    expect(names(['My recruits go quiet after two weeks.'])).not.toContain('save_workflow_display_name');
    expect(names(['Actually, call me Anas B.'])).toContain('save_preferred_name');
  });
});

describe('a blank in the sign-up profile is filled from the conversation, once', () => {
  it('saves whether they are on WFG, and never overwrites what they entered', async () => {
    const acc = account({ preferredName: 'Anas', contractLevel: 'MD' });
    const tool = coachTools(new DiagnosisDraft(), undefined, [], acc).find((t) => t.name === 'save_profile_fact')!;
    expect(tool.description).toMatch(/on WFG or not/);
    await tool.run({ isWfg: true, country: 'United States', contractLevel: 'SMD', statesLicensed: ['tx', 'Texas'] });
    expect(acc.saved).toEqual([{ isWfg: true, country: 'United States', statesLicensed: ['TX'] }]);
    expect(acc.profile.contractLevel).toBe('MD');
    expect(accountNote(acc)).not.toMatch(/Whether they are on WFG is not known/);
  });

  it('is not offered once the profile is complete', () => {
    const full = account({ isWfg: true, country: 'United States', contractLevel: 'SMD', statesLicensed: ['TX'] });
    expect(coachTools(new DiagnosisDraft(), undefined, [], full).map((t) => t.name)).not.toContain('save_profile_fact');
  });
});

describe('a name given in answer is a name', () => {
  it('a bare answer to "what should I call you?" offers the save tool even when a name is on file', () => {
    const known = account({ preferredName: 'Anas', workflowDisplayName: 'Anas' });
    const names = coachTools(new DiagnosisDraft(), undefined, ['Hasan bhagola'], known).map((t) => t.name);
    expect(names).toContain('save_preferred_name');
    expect(accountNote(known)).toMatch(/different name, that one wins/);
  });
});
