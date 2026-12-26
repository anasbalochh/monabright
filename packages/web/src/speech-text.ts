/**
 * What Sage's words become before the browser speaks them. Text only — no
 * browser APIs — so it can be tested on its own.
 */

/**
 * Said letter by letter. The browser read "IUL" and "WFG" as words; an agent
 * hears them as letters.
 */
const SPELLED = /\b(WFG|IUL|SMD|EMD|EVC|BPM|CRM|TBB|BSSOE|SMS|A2P|CE|MD)\b/g;

/**
 * Sage's replies are written to be read on screen, so a few things have to
 * come out before they are spoken: markdown emphasis reads as noise, and the
 * blank line between paragraphs becomes a pause rather than a swallowed break.
 */
export function forSpeech(text: string): string {
  return text
    .replace(/[*_`#]/g, '')
    // A paragraph break is a full stop, unless the sentence already has one.
    .replace(/([.!?])?\s*\n{2,}\s*/g, (_m, end?: string) => (end ? `${end} ` : '. '))
    .replace(/\n/g, ' ')
    .replace(SPELLED, (m) => m.split('').join(' '))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * A reply as short pieces, a sentence or so each.
 *
 * Chrome's network voices stop without a word on an utterance longer than
 * about fifteen seconds — and may never say they ended, which left the
 * conversation waiting on a reply that had gone quiet. Pieces of about a
 * sentence stay well inside that.
 */
export function speechPieces(text: string, max = 200): string[] {
  const pieces: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (sentence.length <= max) {
      pieces.push(sentence);
      continue;
    }
    let part = '';
    for (const clause of sentence.split(/(?<=[,;:—–])\s+/)) {
      if (part && (part + ' ' + clause).length > max) {
        pieces.push(part);
        part = clause;
      } else {
        part = part ? `${part} ${clause}` : clause;
      }
    }
    if (part) pieces.push(part);
  }
  return pieces.map((p) => p.trim()).filter(Boolean);
}

/**
 * Pieces grouped for the natural voice: the first alone, so she starts
 * talking quickly, then a few sentences a request, so a reply is a handful
 * of calls rather than one per sentence.
 */
export function remoteChunks(pieces: string[], max = 400): string[] {
  const chunks: string[] = [];
  for (const [i, piece] of pieces.entries()) {
    const last = chunks[chunks.length - 1];
    if (i > 1 && last !== undefined && (last + ' ' + piece).length <= max) chunks[chunks.length - 1] = `${last} ${piece}`;
    else chunks.push(piece);
  }
  return chunks;
}

/** The first words of a reply as audio, sent by the server with the reply. */
export interface ReadyVoice {
  text: string;
  /** MP3, base64. */
  audio: string;
}
