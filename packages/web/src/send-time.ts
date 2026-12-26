import type { Board } from './api.js';

/**
 * Times an agent types, in their own clock, and what the lead's clock says.
 *
 * A date-and-time field gives "2026-12-24T09:30" with no zone: it means the
 * agent's morning. The lead may be two hours away, so their time is shown
 * beside it rather than left to be worked out.
 */

/** A moment as a date-and-time field wants it, in this computer's zone. */
export const toField = (d: Date): string =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** What was typed, as an instant. Null while it is empty or unreadable. */
export function fromField(value: string): string | null {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
}

/** The next full hour at least half an hour away: a first suggestion to change. */
export function suggested(now = new Date()): string {
  const d = new Date(now.getTime() + 30 * 60_000);
  d.setMinutes(60, 0, 0);
  return toField(d);
}

/** The typed time on the lead's clock, when it reads differently from the agent's. */
export function theirClock(value: string, timezone: string | undefined): string | null {
  const iso = fromField(value);
  if (!iso || !timezone) return null;
  const shown = (timeZone?: string) =>
    new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
  try {
    return shown(timezone) === shown() ? null : shown(timezone);
  } catch {
    return null;
  }
}

/** The follow-ups a new lead goes into that are not paused. */
export const startsNow = (board: Board): string[] =>
  (board.starts ?? []).filter((n) => !board.paused?.includes(n));

/** What adding a lead just did, in one line, from the server's own answer. */
export function addedWords(
  board: Board,
  asked: { agreed: boolean; first: 'now' | 'none' | 'at'; at?: string },
): { words: string; bad: boolean } {
  const lead = board.leads.find((l) => l.id === board.did?.leadId);
  const where = lead?.stage ? `Saved in “${lead.stage}”.` : 'Saved.';
  const say = (more: string, bad = false) => ({ words: `${where} ${more}`.trim(), bad });
  const first = board.did?.first;
  if (first?.sent) return say(`The first ${first.sent === 'sms' ? 'text' : 'email'} has been sent.`);
  if (first?.problem) return say(`The first message was not sent. ${first.problem}`, true);
  if (!startsNow(board).length || lead?.onPipeline === false) return say('');
  if (!asked.agreed) return say('Nothing is sent until you record that they agreed to texts or email.');
  if (asked.first === 'none') return say('Nothing is sent until you start a follow-up on their page.');
  if (asked.first === 'at' && asked.at) {
    const when = new Date(asked.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return say(`The first message goes ${when}.`);
  }
  // Somebody on file already, part way through this follow-up.
  return say('They are already in a follow-up, so it carries on from where it was.');
}
