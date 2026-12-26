import { describe, expect, it } from 'vitest';
import type { TextingStatus } from '../packages/web/src/api.js';
import { textingSentence, textingSteps } from '../packages/web/src/texting-words.js';

/** What the Texting page says about where a registration has got to. */

const at = (state: TextingStatus['state'], entityType: string, more: Partial<TextingStatus> = {}): TextingStatus => ({
  state,
  detail: null,
  refused: null,
  testMode: false,
  mobile: '(214) 555-0199',
  phoneConfirmed: false,
  fields: [],
  details: [{ key: 'entityType', label: 'Type of business', ask: '', value: entityType }],
  editable: false,
  campaign: null,
  terms: null,
  ...more,
});
const now = (t: TextingStatus) => textingSteps(t).find((s) => s.state === 'now')?.label;

describe('an agent with no EIN', () => {
  it('is told a text is coming, and is not shown as having answered it', () => {
    const t = at('waiting', 'Sole proprietor');
    expect(textingSentence(t)).toMatch(/comes to \(214\) 555-0199: reply YES/);
    expect(now(t)).toMatch(/reply YES/);
  });

  it('has nothing left to do once they have', () => {
    const t = at('waiting', 'Sole proprietor', { phoneConfirmed: true });
    expect(textingSentence(t)).toMatch(/nothing for you to do/);
    expect(now(t)).toMatch(/carriers review/);
  });
});

describe('sent back by Monabright AI', () => {
  it('asks for the change, and no longer says that is everything', () => {
    const back = textingSentence(at('ready', 'LLC', { detail: 'The website shows another name.' }));
    expect(back).toMatch(/asked for a change/);
    expect(back).not.toMatch(/That is everything/);
    expect(textingSentence(at('ready', 'LLC'))).toMatch(/That is everything/);
  });
});

describe('what is still missing', () => {
  const field = (label: string) => ({ key: label, label, ask: '', value: '' });
  const says = (...labels: string[]) => textingSentence(at('needs_details', 'LLC', { fields: labels.map(field) }));

  it('is named when it is a little and counted when it is a lot', () => {
    expect(says('EIN')).toMatch(/^One detail is still needed: EIN\./);
    expect(says('EIN', 'Your business website')).toMatch(/^2 details are still needed: EIN, Your business website\./);
    expect(says('a', 'b', 'c', 'd')).toMatch(/^4 details about your business are still needed\./);
    expect(says('EIN')).toMatch(/skip what you do not have yet/);
  });
});

describe('a registered business', () => {
  it('is never asked for a YES', () => {
    const t = at('waiting', 'LLC');
    expect(textingSentence(t)).toMatch(/nothing for you to do/);
    expect(textingSteps(t).some((s) => /YES/.test(s.label))).toBe(false);
  });

  it('ends with every step done', () => {
    expect(textingSteps(at('live', 'LLC')).every((s) => s.state === 'done')).toBe(true);
  });
});
