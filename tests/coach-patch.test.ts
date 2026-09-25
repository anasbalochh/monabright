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
      business: { contactName: 'Sara Mitchell' },
    })) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect((draft.get() as any).business.contactName).toBe('Sara Mitchell');
  });

  it('salvage names exactly what it dropped', () => {
    const { value, dropped } = salvage({ practice: { yearsWriting: 'six' }, business: { contactName: 'Ann' } });
    expect((value as any).business.contactName).toBe('Ann');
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
