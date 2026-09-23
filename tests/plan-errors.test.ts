import { describe, expect, it } from 'vitest';
import { catalog } from '../packages/blocks/src/executor.js';

/**
 * What a rejected plan tells the Builder.
 *
 * These messages are not for a log. They go straight back to the model as a
 * tool result, and they are the only thing it has to correct itself with —
 * so a message that does not say what to fix costs a whole turn budget.
 *
 * That is not hypothetical. `resolve()` reported `issues[0].message` on its
 * own, which for a missing field is the single word "Required". Three real
 * plans hit it: the Builder guessed, failed identically, and ran out of turns.
 * 85 seconds each, $0.21 between them, and no plan produced.
 */

describe('a rejection says what to fix', () => {
  it('names the field, not just that something was required', () => {
    const resolved = catalog.resolve({
      actions: [{ actionId: 'dashboard.create', input: {} }],
    });

    expect(resolved.ok).toBe(false);
    const errors = (resolved as { errors: string[] }).errors;

    // The whole point: a field name has to be in there.
    expect(errors[0]).toMatch(/dashboard\.create/);
    expect(errors[0]).not.toBe('Step 1 (dashboard.create): Required');
    expect(errors[0]).toMatch(/name/);
  });

  it('reports every problem at once, not only the first', () => {
    // One per round trip would mean a model that fixes a field, resubmits,
    // and is told about the next one — which is how four turns disappear.
    const resolved = catalog.resolve({
      actions: [{ actionId: 'sequence.create', input: { name: 'x' } }],
    });

    expect(resolved.ok).toBe(false);
    const message = (resolved as { errors: string[] }).errors[0]!;
    expect(message.split(';').length).toBeGreaterThan(1);
  });

  it('still names the step, so a long plan can be located', () => {
    const resolved = catalog.resolve({
      actions: [
        { actionId: 'pipeline.create', input: { name: 'Leads', stages: ['New', 'Won'] } },
        { actionId: 'field.define', input: {} },
      ],
    });

    expect((resolved as { errors: string[] }).errors[0]).toMatch(/^Step 2 /);
  });

  it('says plainly when the action does not exist', () => {
    const resolved = catalog.resolve({
      actions: [{ actionId: 'pipeline.summon', input: {} }],
    });
    expect((resolved as { errors: string[] }).errors[0]).toMatch(/unknown action "pipeline\.summon"/);
  });

  it('lets a good plan through untouched', () => {
    const resolved = catalog.resolve({
      actions: [{ actionId: 'pipeline.create', input: { name: 'Leads', stages: ['New', 'Won'] } }],
    });
    expect(resolved.ok).toBe(true);
  });
});

describe('a date field accepts dates', () => {
  it('takes an ISO CE due date', () => {
    /**
     * The pattern was `/^d{4}-d{2}-d{2}$/` — no backslashes — so it matched
     * the literal text "dddd-dd-dd" and refused every real date. A team
     * leader's roster with CE dates on it, which is the entire point of the
     * roster, could never be built.
     *
     * It survived a long time because MemoryDb only ever exercised the path
     * with the date left out.
     */
    const resolved = catalog.resolve({
      actions: [
        {
          actionId: 'team.enable',
          input: { members: [{ name: 'Dev Okafor', ceDueOn: '2027-03-14' }] },
        },
      ],
    });
    expect(resolved.ok, 'ok' in resolved ? '' : (resolved as { errors: string[] }).errors.join('; ')).toBe(true);
  });

  it('still refuses something that is not a date', () => {
    const resolved = catalog.resolve({
      actions: [
        { actionId: 'team.enable', input: { members: [{ name: 'Dev', ceDueOn: 'next march' }] } },
      ],
    });
    expect(resolved.ok).toBe(false);
    expect((resolved as { errors: string[] }).errors[0]).toMatch(/ISO date/);
  });
});
