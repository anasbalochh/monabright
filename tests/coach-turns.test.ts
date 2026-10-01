import { describe, expect, it } from 'vitest';
import { coachSystemPrompt } from '../packages/agents/src/coach.js';

/**
 * What the Coach must not spend a turn on.
 *
 * A measured interview ran to 29 turns. Roughly thirteen of them were not
 * questions, and reading the transcript the waste fell into four kinds — each
 * one is a rule below, and each was found in a real conversation rather than
 * imagined.
 *
 * Turn count is not vanity. Every turn is an API call, a wait the owner sits
 * through, and on a voice call a silence. Thirteen wasted turns is roughly
 * half the conversation.
 */

/**
 * Whitespace-normalised, because the prompt is wrapped prose and a rule that
 * happens to break across a line is still the same rule. Matching the raw
 * string would make these tests fail on a reflow, which teaches nobody
 * anything.
 */
const prompt = coachSystemPrompt('text').replace(/\s+/g, ' ');

describe('the same thing is not said three times', () => {
  it('tells her an observation is made once', () => {
    /**
     * Turns 10, 11 and 12 of the measured run all said the same thing about
     * the same leads — bought, called once, gone. Two questions the owner
     * never got asked.
     */
    expect(prompt).toMatch(/Say a thing once/);
    expect(prompt).toMatch(/do not restate it next turn in different words/i);
  });
});

describe('a coach, not an interview (the coach brief)', () => {
  it('lets them lead, with no list of questions of its own', () => {
    expect(prompt).toMatch(/This is not a checklist/);
    expect(prompt).not.toMatch(/Ask, and stop/);
    expect(prompt).not.toMatch(/Sharper versions of what you already ask/);
    expect(prompt).not.toMatch(/What the build needs from you/);
  });

  it('carries no assumptions about the business of its own — facts come from the knowledge base', () => {
    expect(prompt).not.toMatch(/most often underestimate/);
    expect(prompt).toMatch(/You do not carry these facts in your head/);
  });
});

describe('no arithmetic on somebody else’s business', () => {
  it('forbids multiplying what they said', () => {
    /**
     * The measured run produced "that's 720 leads a year", "you're probably
     * closing five to eight" and "you're at 40 percent of where you want to
     * be". The last two are invented: nobody told her a conversion rate.
     *
     * This is rule 6 of the repo — no model does arithmetic on an agent's
     * business — reaching the prompt that was breaking it.
     */
    expect(prompt).toMatch(/Never do arithmetic on their business/i);
    expect(prompt).toMatch(/720 leads a year/);
    expect(prompt).toMatch(/inventing a fact about\s+someone's income/i);
  });
});

describe('the machinery stays out of the conversation', () => {
  it('forbids mentioning the knowledge base', () => {
    /**
     * Verbatim, from the measured run: "The knowledge base doesn't specify the
     * exact window length." That sentence tells a business owner they are
     * talking to a program reading a file.
     */
    expect(prompt).toMatch(/Never mention your own machinery/i);
    expect(prompt).toMatch(/The knowledge base doesn't specify/);
  });

  it('gives her the sentence to use instead', () => {
    // "I don't know" has to have a professional form, or the rule just makes
    // her evasive.
    expect(prompt).toMatch(/I would want to check that before I tell you a number/);
  });
});

describe('the rules stay a list a model can follow', () => {
  it('numbers them without a gap or a repeat', () => {
    // Two rules were inserted in the middle, so the ones after them had to be
    // renumbered by hand. A duplicated number reads as one rule to skip, and a
    // gap reads as one that went missing.
    //
    // The raw prompt, not the normalised one: this is about line starts.
    const rules = [...coachSystemPrompt('text').matchAll(/^(\d{1,2})\. /gm)].map((m) =>
      Number(m[1]),
    );

    expect(rules.length).toBeGreaterThanOrEqual(7);
    expect(new Set(rules).size, `repeated: ${rules.join(', ')}`).toBe(rules.length);
    expect(rules, 'out of order or gapped').toEqual(
      Array.from({ length: rules.length }, (_, i) => i + 1),
    );
  });
});
