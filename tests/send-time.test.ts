import { describe, expect, it } from 'vitest';
import type { Board } from '../packages/web/src/api.js';
import { failed } from '../packages/web/src/api.js';
import { addedWords, fromField, suggested, theirClock, toField } from '../packages/web/src/send-time.js';

/** What the agent is told after adding a lead, and the times they type. */

const board = (did: Board['did'], more: Partial<Board> = {}): Board => ({
  pipeline: 'Clients', stages: ['New Lead'], starts: ['Welcome'], paused: [], did: { leadId: 'o1', ...did },
  leads: [{ id: 'o1', name: 'Eve', contact: '', stage: 'New Lead', createdAt: 0 } as Board['leads'][number]],
  ...more,
});
const yes = { agreed: true, first: 'now' as const };

describe('after a lead is added', () => {
  it('says it was sent only when it was', () => {
    expect(addedWords(board({ leadId: 'o1', first: { sent: 'email', problem: null } }), yes).words).toMatch(/first email has been sent/);
    const bad = addedWords(board({ leadId: 'o1', first: { sent: null, problem: 'The email service could not take it.' } }), yes);
    expect(bad).toEqual({ words: 'Saved in “New Lead”. The first message was not sent. The email service could not take it.', bad: true });
  });

  it('says what happens next when nothing was sent', () => {
    expect(addedWords(board({ leadId: 'o1' }), { agreed: false, first: 'now' }).words).toMatch(/until you record that they agreed/);
    expect(addedWords(board({ leadId: 'o1' }), { agreed: true, first: 'none' }).words).toMatch(/until you start a follow-up/);
    expect(addedWords(board({ leadId: 'o1' }), { agreed: true, first: 'at', at: '2026-12-24T18:00:00Z' }).words).toMatch(/first message goes Dec 2\d/);
    expect(addedWords(board({ leadId: 'o1' }, { starts: [] }), yes).words).toBe('Saved in “New Lead”.');
  });
});

describe('a time typed by the agent', () => {
  it('means their own clock, and comes back the same', () => {
    expect(fromField('2026-12-24T09:30')).toBe(new Date(2026, 11, 24, 9, 30).toISOString());
    expect(toField(new Date(2026, 11, 24, 9, 30))).toBe('2026-12-24T09:30');
    expect([fromField(''), fromField('soon')]).toEqual([null, null]);
  });

  it('starts from the next full hour, never one that is nearly here', () => {
    expect(suggested(new Date(2026, 11, 24, 9, 10))).toBe('2026-12-24T10:00');
    expect(suggested(new Date(2026, 11, 24, 9, 50))).toBe('2026-12-24T11:00');
  });

  it('is shown on the lead’s clock only when that reads differently', () => {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(theirClock('2026-12-24T09:30', here)).toBeNull();
    const far = here === 'Pacific/Kiritimati' ? 'America/Chicago' : 'Pacific/Kiritimati';
    expect(theirClock('2026-12-24T09:30', far)).toMatch(/\d:30/);
    expect(theirClock('2026-12-24T09:30', 'nowhere')).toBeNull();
  });
});

describe('a failure the server sent no words for', () => {
  it('never shows as a blank line', () => {
    for (const status of [408, 429, 500, 502, 504]) expect(failed(status).length).toBeGreaterThan(20);
  });
});
