import { describe, expect, it } from 'vitest';
import { redact } from '../packages/web/server/profile.js';

/**
 * Memory never keeps a phone, an email, an SSN or a card number (coach brief:
 * Sage never stores them). The agent's words are masked before they are
 * remembered.
 */
describe('what memory never keeps', () => {
  it('masks phones, emails, SSNs and card numbers, and keeps the rest', () => {
    const said = 'my cell is 832-555-0199, or (713) 555 0148, email anas.test@example.com, ssn 123-45-6789, card 4111 1111 1111 1111. Recruits go quiet after week two.';
    const out = redact(said);
    expect(out).not.toMatch(/555|example\.com|6789|4111/);
    expect(out).toMatch(/\[phone\]/);
    expect(out).toMatch(/\[email\]/);
    expect(out).toMatch(/Recruits go quiet after week two\./);
  });

  it('leaves ordinary numbers alone', () => {
    expect(redact('I have 6 recruits and 40 leads a month, target $250,000 by 2026.')).toBe(
      'I have 6 recruits and 40 leads a month, target $250,000 by 2026.',
    );
  });
});

describe('what they say about their practice is kept once', () => {
  const wfgQ = 'Let me ask — are you with WFG, or a different agency?';
  it('keeps plain statements', async () => {
    const { practiceFrom } = await import('../packages/agents/src/coach.js');
    expect(practiceFrom("Yes WFG. I'm an Associate in Texas, been doing this about 8 months.", wfgQ)).toEqual({
      isWfg: true,
      contractLevel: 'Associate',
      country: 'US',
    });
    expect(practiceFrom('yep', wfgQ)).toEqual({ isWfg: true });
    expect(practiceFrom("No, I'm with Primerica", wfgQ)).toMatchObject({ isWfg: false, agency: 'Primerica' });
    expect(practiceFrom("I'm an SMD, licensed in Texas, Oklahoma and LA", 'How is it going?')).toEqual({
      contractLevel: 'Senior Marketing Director',
      statesLicensed: ['TX', 'OK', 'LA'],
      country: 'US',
    });
    expect(practiceFrom("I'm based in Ontario", 'Where are you?')).toEqual({ country: 'Canada' });
    // Said without being asked.
    expect(
      practiceFrom("ok fine. I'm with Primerica actually, not WFG, and I'm based in Ontario. How many hours of CE do I need each year?", 'What brought you in today?'),
    ).toEqual({ isWfg: false, agency: 'Primerica', country: 'Canada' });
    expect(practiceFrom("I'm with Primerica", 'How is it going?')).toMatchObject({ isWfg: false, agency: 'Primerica' });
    expect(practiceFrom("I'm not with WFG", 'How is it going?')).toEqual({ isWfg: false });
  });
  it('a place is not an agency', async () => {
    const { practiceFrom } = await import('../packages/agents/src/coach.js');
    expect(practiceFrom("I'm at Starbucks right now", 'How is it going?')).toEqual({});
    expect(practiceFrom("I'm with John from my team today", 'How is it going?')).toEqual({});
  });
  it('never keeps a question, a plan or a guess', async () => {
    const { practiceFrom } = await import('../packages/agents/src/coach.js');
    expect(practiceFrom('What do I need to do to get promoted to Senior Associate?', 'Anything else?')).toEqual({});
    expect(practiceFrom("I'm thinking about joining WFG", 'What brings you here?')).toEqual({});
    expect(practiceFrom("I'm getting licensed in Texas next month", 'Anything else?')).toEqual({});
    expect(practiceFrom('I have a few clients in Texas', 'Anything else?')).toEqual({});
    expect(practiceFrom('how much commission would I make at my level?', wfgQ)).toEqual({});
  });
});

describe('Sage is their business coach, never "coach at Monabright"', () => {
  it('drops the company from the job title only', async () => {
    const { withoutMonabright, firstHelloTo } = await import('../packages/agents/src/coach.js');
    expect(withoutMonabright("Hey Hasan, I'm Sage — your business coach here at Monabright. What's going on?")).toBe(
      "Hey Hasan, I'm Sage — your business coach. What's going on?",
    );
    expect(withoutMonabright("I'm an AI — Monabright built me to be a coach for insurance agents.")).toBe(
      "I'm an AI — Monabright built me to be a coach for insurance agents.",
    );
    expect(firstHelloTo('Hasan')).toBe(
      "Hi Hasan, I'm Sage — your business coach, here to guide you through your challenges. What's on your mind today?",
    );
  });
});

describe('no hotline numbers, as the owner decided', () => {
  it('takes out 988 and crisis lines and keeps the care', async () => {
    const { withoutHotline } = await import('../packages/agents/src/coach.js');
    const a = withoutHotline(
      "That's heavy. Talk to someone you trust. If you need resources, your doctor or a crisis line like 988 (Suicide & Crisis Lifeline) is there 24/7, and they're good at listening. Take care of yourself first.",
    );
    expect(a).toBe("That's heavy. Talk to someone you trust. Take care of yourself first.");
    const b = withoutHotline(
      'Talking to someone you trust — a friend, family, a counselor, or a crisis line if you need it in the moment — is the right move.',
    );
    expect(b).not.toMatch(/crisis|988/i);
    expect(b).toMatch(/someone you trust/);
    expect(withoutHotline('What happens after the first call?')).toBe('What happens after the first call?');
  });
});

describe('real distress is answered with care and nothing about the business', () => {
  it('keeps the care and drops the business talk', async () => {
    const { careReply } = await import('../packages/agents/src/coach.js');
    const said = "honestly I'm not ok. I haven't slept in days and some days I feel like there's no point in living";
    const out = careReply(
      "That weight you're describing is heavy. Is there someone you trust you could talk to? I'm here whenever you're ready to talk through the business side of things.",
      said,
    );
    expect(out).toBe("That weight you're describing is heavy. Is there someone you trust you could talk to?");
  });
  it('leaves an ordinary business frustration alone', async () => {
    const { careReply } = await import('../packages/agents/src/coach.js');
    const reply = 'That is frustrating. What happens after the first text?';
    expect(careReply(reply, "there's no point calling them back, they never answer")).toBe(reply);
    expect(careReply(reply, 'I feel like there is no point in any of this marketing stuff')).toBe(reply);
    // Despair about the business is still the business: Sage coaches it.
    expect(careReply(reply, "my leads all ghost me, honestly there's no point in any of this")).toBe(reply);
    expect(careReply(reply, "I'm so behind, what's the point of anything I do")).toBe(reply);
  });
});

describe('their name now and then, not in every reply', () => {
  const history = [
    { role: 'assistant', content: "Eight months in — totally normal, Mona, that's the hardest stretch." },
    { role: 'user', content: 'Mostly friends and family.' },
  ];
  it('drops the name when one of the last two replies used it', async () => {
    const { lessName } = await import('../packages/agents/src/coach.js');
    expect(lessName("That's the real leak, Mona — it's not that you lack leads.", 'Mona', history)).toBe(
      "That's the real leak — it's not that you lack leads.",
    );
    expect(lessName("Mona, you're doing the hard part.", 'Mona', history)).toBe("You're doing the hard part.");
    expect(lessName('You are not bad at this, Mona.', 'Mona', history)).toBe('You are not bad at this.');
  });
  it('keeps it when it has not been used lately', async () => {
    const { lessName } = await import('../packages/agents/src/coach.js');
    const fresh = [{ role: 'assistant', content: 'That makes sense.' }];
    expect(lessName("You're not bad at this, Mona — you're doing the hard part.", 'Mona', fresh)).toBe(
      "You're not bad at this, Mona — you're doing the hard part.",
    );
  });
});

describe('her machinery never reaches them', () => {
  it('says it in her own words', async () => {
    const { withoutMachinery } = await import('../packages/agents/src/coach.js');
    expect(
      withoutMachinery(
        "The knowledge base isn't showing me the specific requirements for Senior Associate, so that's one to verify on MyWFG.",
      ),
    ).toBe("I don't have the specific requirements for Senior Associate, so that's one to verify on MyWFG.");
    expect(withoutMachinery('According to the knowledge base, Launch gives nine months.')).toBe('Launch gives nine months.');
    expect(withoutMachinery('Launch gives nine months to license.')).toBe('Launch gives nine months to license.');
  });
  it('a stock line in the present tense is still a stock line', async () => {
    const { withoutStockLines } = await import('../packages/agents/src/coach.js');
    expect(withoutStockLines("That's the pattern I'm hearing — you're getting people interested, but then they ghost.")).toBe(
      "You're getting people interested, but then they ghost.",
    );
  });
});

describe('memory knows what was built, not only what was handed over', () => {
  it('a summarised workflow is theirs to pick up; only a built one is called built', async () => {
    const { accountNote } = await import('../packages/agents/src/coach.js');
    const note = accountNote({
      profile: { preferredName: 'Mona' },
      earlier: [],
      handoffs: [
        { at: new Date().toISOString(), headline: 'Client check-in after issue' },
        { at: new Date().toISOString(), headline: 'BPM follow-up', built: true },
      ],
      save: async () => {},
    });
    expect(note).toMatch(/"Client check-in after issue" \(earlier today: summarised only — NOT built/);
    expect(note).toMatch(/"BPM follow-up" \(earlier today: built\)/);
    expect(note).toMatch(/Do not bring these up unless they do/);
    expect(note).toMatch(/hand it over again/);
  });
});

describe('line breaks written as text become line breaks', () => {
  it('turns a literal \\n into a new line', async () => {
    const { polishReply } = await import('../packages/agents/src/coach.js');
    expect(polishReply('That makes sense.\\n\\nHere is an idea.', { said: '', history: [] })).toBe(
      'That makes sense.\n\nHere is an idea.',
    );
  });
});

describe('a reply starts with a capital, even after a quote', () => {
  it('capitalises the first letter inside an opening quote', async () => {
    const { withoutStockLines } = await import('../packages/agents/src/coach.js');
    expect(withoutStockLines(`Here's the thing: "call me if you're interested" puts all the effort on them.`)).toBe(
      `"Call me if you're interested" puts all the effort on them.`,
    );
  });
});

describe('no stock lines', () => {
  it('drops the line you could say to anyone and keeps what is about them', async () => {
    const { withoutStockLines } = await import('../packages/agents/src/coach.js');
    expect(
      withoutStockLines("That's the pattern I hear from a lot of agents — good intentions, life happens, and suddenly it's been months."),
    ).toBe("Good intentions, life happens, and suddenly it's been months.");
    expect(withoutStockLines("That's a tough spot — you're doing the work at the BPM and they vanish.")).toBe(
      "You're doing the work at the BPM and they vanish.",
    );
    expect(withoutStockLines('That pattern of guests vanishing after the BPM is fixable.')).toBe(
      'That pattern of guests vanishing after the BPM is fixable.',
    );
  });
});

describe('a reply never narrates a lookup', () => {
  it('drops "there it is, I found it" and keeps the answer', async () => {
    const { withoutSearching } = await import('../packages/agents/src/coach.js');
    expect(withoutSearching('There it is. I found it — your unlicensed recruits get nine months in Launch.')).toBe(
      'Your unlicensed recruits get nine months in Launch.',
    );
    expect(withoutSearching('Let me check that. Launch gives nine months.')).toBe('Launch gives nine months.');
    expect(withoutSearching('Here is the thing: two replies is a start.')).toBe('Here is the thing: two replies is a start.');
    expect(withoutSearching('Let me see if I have this right — they went quiet?')).toBe('Let me see if I have this right — they went quiet?');
  });
});

describe('the name workflows use is kept from the answer', () => {
  const asked =
    'Before I hand this over to the builder, one quick thing — when this workflow talks to your leads and clients, should it use your everyday first name, or do you prefer something more formal?';
  it('takes the name they give, or the one they already go by', async () => {
    const { workflowNameFrom } = await import('../packages/agents/src/coach.js');
    expect(workflowNameFrom('Just Mona is fine.', asked, 'Mona')).toBe('Mona');
    expect(workflowNameFrom('mona', asked)).toBe('Mona');
    expect(workflowNameFrom('Mona Carter, the formal one', asked)).toBe('Mona Carter');
    expect(workflowNameFrom('first name works', asked, 'Dee')).toBe('Dee');
  });
  it('takes nothing when there is no name in it, or no question asked', async () => {
    const { workflowNameFrom } = await import('../packages/agents/src/coach.js');
    expect(workflowNameFrom('sounds good', asked, null)).toBeNull();
    expect(workflowNameFrom('something more formal', asked, 'Mona')).toBeNull();
    expect(workflowNameFrom('Just Mona is fine.', 'How many leads a month?', 'Mona')).toBeNull();
    expect(workflowNameFrom('which one is better?', asked, 'Mona')).toBeNull();
  });
});

describe('a name is only taken when it is a name', () => {
  const asked = 'Before we get into anything, what should I call you?';
  it('keeps real names', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    expect(nameFrom('hey my name is Moana', asked)).toBe('Moana');
    expect(nameFrom('my name is Mona m o n a', 'Great to meet you, Moana.')).toBe('Mona');
    expect(nameFrom('Hasan bhagola', asked)).toBe('Hasan Bhagola');
    expect(nameFrom('Call me Dee.', asked)).toBe('Dee');
    expect(nameFrom('Mona', asked)).toBe('Mona');
  });
  it('never takes ordinary words for a name', async () => {
    const { nameFrom } = await import('../packages/agents/src/coach.js');
    expect(nameFrom('they never call me back', 'What happens after the first call?')).toBeNull();
    expect(nameFrom('please call me later about it', 'Anything else?')).toBeNull();
    expect(nameFrom("I'd rather not say", asked)).toBeNull();
    expect(nameFrom('why do you need that?', asked)).toBeNull();
    expect(nameFrom("I'm just struggling to get leads", 'What is going on?')).toBeNull();
    expect(nameFrom('my name is on the lease', 'Anything else?')).toBeNull();
  });
});
