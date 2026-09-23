import { describe, expect, it } from 'vitest';
import {
  PainArea,
  REMEDIES,
  Requested,
  remedyLines,
  unaddressedPains,
  type PainPoint,
} from '../packages/shared/src/diagnosis.js';

/**
 * The promise: the Coach works out what is wrong, and the Builder builds the
 * answer to *that*.
 *
 * Before this table existed, the two halves were only related by the model
 * being sensible. An agent whose problem was that no leads ever reached them
 * could be handed a follow-up sequence, and nothing in the system would notice
 * — the plan would validate, the build would succeed, and the owner would get a
 * CRM that was beside the point.
 *
 * These tests pin the linkage in both directions: every problem has a build,
 * and a build that does not answer the diagnosed problem is refused.
 */

const empty = Requested.parse({});

const pain = (area: PainArea, ownerSeverity = 4, evidence = 'they said so'): PainPoint => ({
  area,
  evidence,
  ownerSeverity,
});

const sequence = Requested.parse({
  sequences: [{ name: 'No-answer follow-up', channel: 'sms', stepCount: 5 }],
});
const form = Requested.parse({ forms: [{ name: 'Get a quote' }] });
const pipeline = Requested.parse({
  pipelines: [{ name: 'New leads', stages: ['New', 'Contacted', 'Placed'] }],
});
const dashboard = Requested.parse({ dashboards: ['Where I stand'] });

describe('every problem the Coach can name has a build that answers it', () => {
  it('covers the whole vocabulary — a new problem cannot be added without one', () => {
    for (const area of PainArea.options) {
      expect(REMEDIES[area], `no remedy defined for ${area}`).toBeDefined();
      expect(REMEDIES[area].problem.length).toBeGreaterThan(0);
      expect(REMEDIES[area].answer.length).toBeGreaterThan(0);
    }
  });

  it('treats an empty build as answering nothing', () => {
    for (const area of PainArea.options) {
      expect(REMEDIES[area].needs(empty), `${area} claims an empty build answers it`).toBe(false);
    }
  });
});

describe('the right build for the right problem', () => {
  it('a follow-up problem is answered by a sequence', () => {
    expect(unaddressedPains([pain('lead_followup')], sequence)).toEqual([]);
  });

  it('a follow-up problem is NOT answered by a pipeline', () => {
    // The exact failure this table exists to catch: leads go cold, and the
    // owner is handed somewhere tidy to watch them go cold.
    const missed = unaddressedPains([pain('lead_followup')], pipeline);
    expect(missed).toHaveLength(1);
    expect(missed[0]!.answer).toMatch(/follow-up sequence/i);
  });

  it('a lead capture problem is answered by a form', () => {
    expect(unaddressedPains([pain('lead_capture')], form)).toEqual([]);
  });

  it('a lead capture problem is NOT answered by a sequence', () => {
    // Nothing to follow up, because nothing arrives.
    expect(unaddressedPains([pain('lead_capture')], sequence)).toHaveLength(1);
  });

  it('an organisation problem is answered by a pipeline', () => {
    expect(unaddressedPains([pain('organisation')], pipeline)).toEqual([]);
  });

  it('a visibility problem is answered by a dashboard, not by a sequence', () => {
    expect(unaddressedPains([pain('visibility')], dashboard)).toEqual([]);
    expect(unaddressedPains([pain('visibility')], sequence)).toHaveLength(1);
  });

  it('two problems need two builds', () => {
    const both = [pain('lead_followup'), pain('lead_capture')];
    expect(unaddressedPains(both, sequence)).toHaveLength(1);
    expect(unaddressedPains(both, form)).toHaveLength(1);

    const answered = Requested.parse({
      sequences: [{ name: 'No-answer follow-up', channel: 'sms', stepCount: 5 }],
      forms: [{ name: 'Get a quote' }],
    });
    expect(unaddressedPains(both, answered)).toEqual([]);
  });
});

describe('severity decides what counts as a miss', () => {
  it('something mentioned in passing is not a build obligation', () => {
    expect(unaddressedPains([pain('visibility', 2)], empty)).toEqual([]);
  });

  it('something they said was costing them is', () => {
    expect(unaddressedPains([pain('visibility', 3)], empty)).toHaveLength(1);
    expect(unaddressedPains([pain('visibility', 5)], empty)).toHaveLength(1);
  });
});

describe('what the owner is shown', () => {
  it('puts the thing that hurts most first', () => {
    const lines = remedyLines(
      [pain('lead_capture', 2), pain('lead_followup', 5), pain('organisation', 3)],
      Requested.parse({}),
    );
    expect(lines.map((l) => l.area)).toEqual(['lead_followup', 'organisation', 'lead_capture']);
  });

  it('keeps the owner’s own words against the problem', () => {
    const [line] = remedyLines(
      [pain('lead_followup', 4, 'honestly they just sit there')],
      sequence,
    );
    expect(line!.evidence).toBe('honestly they just sit there');
  });

  it('names what is being built, not just that something is', () => {
    const [line] = remedyLines([pain('lead_followup')], sequence);
    expect(line!.addressed).toBe(true);
    expect(line!.builds).toEqual(['No-answer follow-up (5 steps by sms)']);
  });

  it('shows a gap rather than hiding it', () => {
    const [line] = remedyLines([pain('lead_followup')], pipeline);
    expect(line!.addressed).toBe(false);
    expect(line!.builds).toEqual([]);
  });
});

describe('consent is answered by anything that sends', () => {
  it('a sequence brings consent capture with it', () => {
    // consent.enable is ordered before anything that sends, so requesting a
    // sequence is itself the remedy.
    expect(unaddressedPains([pain('consent_compliance')], sequence)).toEqual([]);
    expect(unaddressedPains([pain('consent_compliance')], form)).toEqual([]);
  });

  it('a pipeline alone does not, because nothing sends', () => {
    expect(unaddressedPains([pain('consent_compliance')], pipeline)).toHaveLength(1);
  });
});
