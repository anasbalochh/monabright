/**
 * Turns the level into "mouth moving or not", without flicker: it opens at a
 * louder level than it closes at, and stays open through the short dips
 * inside a word.
 */
export function voiceGate(opts: { open?: number; close?: number; holdMs?: number } = {}) {
  const open = opts.open ?? 0.015;
  const close = opts.close ?? 0.007;
  // Long enough to ride over the gaps between words; a pause between
  // sentences closes it.
  const holdMs = opts.holdMs ?? 300;
  let on = false;
  let quietSince = 0;
  return (level: number, now: number): boolean => {
    if (level >= open) {
      on = true;
      quietSince = 0;
    } else if (on && level < close) {
      if (!quietSince) quietSince = now;
      if (now - quietSince >= holdMs) on = false;
    } else if (on) {
      quietSince = 0;
    }
    return on;
  };
}
