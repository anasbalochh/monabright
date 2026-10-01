import { describe, expect, it } from 'vitest';
import { DiagnosisDraft, coachTools, salvage } from '../packages/agents/src/coach.js';
import { interviewState } from '../packages/agents/src/interview.js';

/**
 * A turn's notes are kept even when one of them is wrong.
 *
 * Seen in production: the Coach recorded "what happens after no answer" in
 * the same call as a channel spelled "text". The whole call was refused, the
 * answer was lost, Sage asked the question again — and wrote the entire
 * patch out a second time first, which is where a 15-second turn went.
 */
const update = (draft: DiagnosisDraft) => coachTools(draft).find((t) => t.name === 'update_diagnosis')!;

describe('update_diagnosis keeps the good part of a patch', () => {
  it('records the answer even when another field in the call is wrong', async () => {
    const draft = new DiagnosisDraft();
    const out = (await update(draft).run({
      leadFlow: { whatHappensAfterNoAnswer: 'they sit in a Google Sheet' },
      practice: { inventedField: 'x' },
    })) as { ok: boolean; notRecorded?: string[] };
    expect(out.ok).toBe(true);
    expect(out.notRecorded?.join(' ')).toMatch(/inventedField/);
    expect((draft.get() as any).leadFlow.whatHappensAfterNoAnswer).toBe('they sit in a Google Sheet');
  });

  it('reads "text" as the sms channel rather than refusing it', async () => {
    const draft = new DiagnosisDraft();
    await update(draft).run({ operations: { channels: ['text', 'Email'] } });
    expect((draft.get() as any).operations.channels).toEqual(['sms', 'email']);
  });

  it('ignores what the judgement pass owns instead of losing the rest', async () => {
    const draft = new DiagnosisDraft();
    const out = (await update(draft).run({
      requested: { sequences: [{ name: 'x', channel: 'text', stepCount: 3 }] },
      practice: { yearsWriting: 6 },
    })) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect((draft.get() as any).practice.yearsWriting).toBe(6);
  });

  it('never records a phone, an email or a legal name — the Builder collects those', async () => {
    const draft = new DiagnosisDraft();
    const out = (await update(draft).run({
      business: { phone: '713-555-0148', email: 'marcus@example.com', legalName: 'Reed Financial Group LLC' },
      practice: { yearsWriting: 6 },
    })) as { ok: boolean; notRecorded?: string[] };
    expect(out.ok).toBe(true);
    expect(out.notRecorded?.join(' ')).toMatch(/business/);
    expect((draft.get() as any).business).toBeUndefined();
    expect((draft.get() as any).practice.yearsWriting).toBe(6);
  });

  it('salvage names exactly what it dropped', () => {
    const { value, dropped } = salvage({ practice: { yearsWriting: 'six' }, leadFlow: { monthlyVolume: 40 } });
    expect((value as any).leadFlow.monthlyVolume).toBe(40);
    expect(dropped.join(' ')).toMatch(/practice\.yearsWriting/);
  });
});

describe('the consent answer has somewhere to go', () => {
  it('and once recorded, the topic is closed — Sage asked it twice in production', async () => {
    const draft = new DiagnosisDraft();
    await update(draft).run({ operations: { consentCaptured: 'yes', consentHow: "on the vendor's form" } });
    const state = interviewState(draft.get() as Record<string, unknown>, []);
    expect(state.done.join(' ')).toMatch(/agreed to be contacted/);
  });
});

describe('Sage does not go back over what is recorded', () => {
  it('a question about something already on file is caught, however it is worded', async () => {
    // All three are real questions from one production conversation, asked
    // after "they just sit in the sheet, nobody follows up" was recorded.
    const { asksHeldTopic } = await import('../packages/agents/src/interview.js');
    const draft = { leadFlow: { whatHappensAfterNoAnswer: 'they sit in the sheet, nobody follows up' } };
    for (const q of [
      'What happens in that first hour after the first unanswered call?',
      'When you say the leads sit after nobody answers — does anyone go back to those leads at all?',
      "When a lead doesn't pick up, what happens next?",
    ]) {
      expect(asksHeldTopic(q, draft), q).toMatch(/does not pick up/);
    }
  });

  it('but an open topic is left alone', async () => {
    const { asksHeldTopic } = await import('../packages/agents/src/interview.js');
    expect(asksHeldTopic('What happens after a lead does not answer?', {})).toBeNull();
    expect(asksHeldTopic('Which states are you licensed in?', { leadFlow: { whatHappensAfterNoAnswer: 'x' } })).toBeNull();
  });
});

describe('the owner ends the interview when they say so', () => {
  it('"that\'s everything, please write up the summary" means finish — Sage asked another question in production', async () => {
    const { wantsToFinish, briefing } = await import('../packages/agents/src/interview.js');
    const history = [
      { role: 'assistant', content: 'Has compliance cleared it?' },
      { role: 'user', content: "Not yet. That's everything from me, please write up the summary." },
    ];
    expect(wantsToFinish(history)).toBe(true);
    expect(briefing({}, history, { turnsTaken: 10, maxTurns: 24 })).toMatch(/asked for the workflow to be built/);
  });

  it("'that is all, thanks' ends a coaching conversation; it does not ask for a build", async () => {
    const { wantsToFinish } = await import('../packages/agents/src/interview.js');
    expect(wantsToFinish([{ role: 'user', content: "That's all for today, thanks Sage." }])).toBe(false);
    expect(wantsToFinish([{ role: 'user', content: "Ok I'm done, talk later." }])).toBe(false);
    expect(wantsToFinish([{ role: 'user', content: 'Yes, build it for me.' }])).toBe(true);
  });

  it('an ordinary answer does not', async () => {
    const { wantsToFinish } = await import('../packages/agents/src/interview.js');
    expect(wantsToFinish([{ role: 'user', content: 'Texas and Oklahoma, CE is current.' }])).toBe(false);
  });
});
