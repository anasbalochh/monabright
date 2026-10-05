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
