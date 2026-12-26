import { describe, expect, it } from 'vitest';
import { voiceGate } from '../packages/web/src/voice-gate.js';

/**
 * Her mouth follows her voice: open while there is sound, closed in the gaps
 * between sentences, and not flickering on the short dips inside a word.
 */
describe('voice gate', () => {
  it('stays closed through silence and opens on speech', () => {
    const gate = voiceGate();
    expect(gate(0, 0)).toBe(false);
    expect(gate(0.005, 16)).toBe(false);
    expect(gate(0.08, 32)).toBe(true);
  });

  it('stays open through a short dip inside a word', () => {
    const gate = voiceGate({ holdMs: 180 });
    gate(0.08, 0);
    expect(gate(0.002, 50)).toBe(true);
    expect(gate(0.002, 150)).toBe(true);
    expect(gate(0.06, 170)).toBe(true);
    // The dip ended, so the hold starts again from the next one.
    expect(gate(0.002, 300)).toBe(true);
    expect(gate(0.002, 450)).toBe(true);
  });

  it('closes once the voice has been quiet for the hold time', () => {
    const gate = voiceGate({ holdMs: 180 });
    gate(0.08, 0);
    gate(0.002, 100);
    expect(gate(0.002, 279)).toBe(true);
    expect(gate(0.002, 280)).toBe(false);
  });

  it('needs a louder level to open than it closes at', () => {
    const gate = voiceGate({ open: 0.02, close: 0.01 });
    expect(gate(0.015, 0)).toBe(false); // between the two: not enough to open
    gate(0.05, 10);
    expect(gate(0.015, 500)).toBe(true); // between the two: not enough to close
  });
});
