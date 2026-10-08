import { describe, expect, it } from 'vitest';
import { forSpeech, speechPieces } from '../packages/web/src/speech-text.js';

/**
 * A reply is spoken in short pieces. Chrome's network voices stop without a
 * word on an utterance longer than about fifteen seconds, which left the
 * conversation waiting on a reply that had gone quiet.
 */
describe('abbreviations are said letter by letter', () => {
  it('WFG, IUL, SMD and BPM are spelled out; ordinary words are left alone', () => {
    expect(forSpeech('Your **IUL** client at the WFG BPM, ask your SMD.')).toBe(
      'Your I U L client at the W F G B P M, ask your S M D.',
    );
    expect(forSpeech('Medical cover for your mom.')).toBe('Medical cover for your mom.');
  });
  it('a paragraph break is one full stop, never two', () => {
    expect(forSpeech('Good to see you back.\n\nWhat is on your mind')).toBe('Good to see you back. What is on your mind');
    expect(forSpeech('A thought\n\nAnother')).toBe('A thought. Another');
  });
});

describe('a reply is spoken in short pieces', () => {
  it('one piece a sentence', () => {
    expect(speechPieces('That makes sense. Here is an idea! Does that help?')).toEqual([
      'That makes sense.',
      'Here is an idea!',
      'Does that help?',
    ]);
  });

  it('a long sentence is broken at its commas, and no piece runs long', () => {
    const long =
      'That early excitement fading into excuses is so classic, it is not that they stopped caring, it is that nothing is nudging them between training sessions, so other things fill the gap, and by the second week the habit is gone, which is why the first two weeks matter so much.';
    const pieces = speechPieces(long);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= 200)).toBe(true);
    expect(pieces.join(' ')).toBe(long);
  });
});
