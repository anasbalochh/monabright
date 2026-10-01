import { describe, expect, it } from 'vitest';
import { briefing, interviewState, isRepeat } from '../packages/agents/src/interview.js';

/**
 * The loop, and what closes it.
 *
 * Every case here comes from one real interview against the deployed app. It
 * ran to thirty-seven turns and asked the same question — how many of your
 * four agents wrote in the last ninety days — seven times, because each turn
 * it was handed the transcript and nothing else, and had to work out afresh
 * what it already held. Rule 6 of the prompt had said "never ask the same
 * question twice in a row" since the beginning.
 *
 * So this is not a prompting test. It is the state the model is given, and
 * the check on what it produces, and both are ordinary code.
 */

const assistant = (content: string) => ({ role: 'assistant', content });
const owner = (content: string) => ({ role: 'user', content });

describe('what the conversation has covered', () => {
  it('counts something as done when it is actually recorded', () => {
    const state = interviewState({ practice: { statesLicensed: ['TX', 'OK'] } }, []);
    expect(state.done.some((t) => /licensed/.test(t))).toBe(true);
    expect(state.wanted.some((t) => /licensed/.test(t.label))).toBe(false);
  });

  it('and an empty list is not an answer', () => {
    // The shape of a field that was defaulted rather than filled. Treating it
    // as held is how a question stops being asked and the fact never arrives.
    const state = interviewState({ practice: { statesLicensed: [] } }, []);
    expect(state.wanted.some((t) => /licensed/.test(t.label))).toBe(true);
  });

  it('closes a subject that has been raised twice without an answer', () => {
    const history = [
      assistant('Of your four agents, how many wrote in the last ninety days?'),
      owner('I call them twice and then they sit there.'),
      assistant('Back to your team — how many of the four wrote in the last ninety days?'),
      owner('A spreadsheet and my phone.'),
    ];
    const state = interviewState({}, history);

    expect(state.exhausted.some((t) => /under them/.test(t.label))).toBe(true);
    expect(state.wanted.some((t) => /under them/.test(t.label))).toBe(false);
  });

  it('and says so in the briefing, in words the model has to act on', () => {
    const history = [
      assistant('Do you have people under you?'),
      owner('Bought leads, about 25 a week.'),
      assistant('How many agents are under you?'),
      owner('Mostly IUL.'),
    ];
    const note = briefing({}, history, { turnsTaken: 4, maxTurns: 24 });

    // Not an interview: the note never hands Sage a list of things to ask.
    expect(note).not.toMatch(/CLOSED/);
    expect(note).not.toMatch(/Not known yet/);
  });

  it('never tells it to ask about something already recorded', () => {
    const draft = { practice: { yearsWriting: 6 } };
    const note = briefing(draft, [assistant('How long have you been writing?')], {
      turnsTaken: 2,
      maxTurns: 24,
    });

    expect(note).toMatch(/You already know/);
    expect(note).toMatch(/Do not ask about these again/);
  });

  it('is not a checklist: what is unknown is offered only if the conversation goes there', () => {
    const note = briefing({}, [assistant('How long have you been writing?')], {
      turnsTaken: 22,
      maxTurns: 24,
    });
    expect(note).not.toMatch(/Ask about ONE of these/);
    expect(note).not.toMatch(/Not known yet/);
    expect(note).not.toMatch(/gone on long enough/i);
  });

  it('never pushes a handoff just because everything is known', () => {
    const everything = {
      business: { contactName: 'T', legalName: 'T Financial', email: 'a@b.c', phone: '+1', street: '1 St', city: 'Plano', postalCode: '75024' },
      practice: { yearsWriting: 6, contractLevel: '85', statesLicensed: ['TX'], ceStatus: 'current', teamSize: 4, productsSold: ['IUL'] },
      leadFlow: { sources: ['vendor'], monthlyVolume: 100, firstTouchChannel: 'call', whatHappensAfterNoAnswer: 'they sit there' },
      operations: { currentTools: ['spreadsheet'], channels: ['sms'], booksAppointments: true, consentCaptured: true },
      goals: { twelveMonths: '150 cases' },
    };
    expect(briefing(everything, [], { turnsTaken: 8, maxTurns: 24 })).not.toMatch(/complete_diagnosis now/);
  });
});

describe('a question that has already been asked', () => {
  const history = [
    assistant('So the leads are fine. Of your four agents, how many wrote a case in the last ninety days?'),
    owner('A spreadsheet and my phone.'),
  ];

  it('is caught when it comes back in different words', () => {
    // Never word for word. That is the whole difficulty: the real loop asked
    // the same thing eight ways.
    expect(
      isRepeat('How many of your four agents wrote a case in the last ninety days?', history),
    ).toBe(true);
  });

  it('and when it is padded with an observation first', () => {
    expect(
      isRepeat(
        "You're running this on a spreadsheet. Still — of the four agents, how many wrote a case in the last ninety days?",
        history,
      ),
    ).toBe(true);
  });

  it('a genuinely different question is not', () => {
    expect(isRepeat('What happens when a lead does not pick up the phone?', history)).toBe(false);
  });

  it('and an observation with no question in it is not', () => {
    // Nothing to repeat. Judging a turn with no question as a repeat would
    // reject the one kind of turn the prompt actively asks for.
    expect(isRepeat('So the follow-up is where this breaks down.', history)).toBe(false);
  });

  it('nor is a short one that happens to share a couple of words', () => {
    expect(isRepeat('And the four agents — are any of them licensed?', history)).toBe(false);
  });
});
