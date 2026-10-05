import { describe, expect, it } from 'vitest';
import { sequenceCreate } from '../packages/blocks/src/actions.js';
import { MemoryDb } from '../packages/web/server/memory-db.js';

/**
 * A workflow built a second time.
 *
 * Seen in a Chrome run: an agent asked Sage for a recruit check-in again. The
 * first "New Recruit Check-In" and its trigger were still active, the new
 * trigger found two sequences by that name, and the build failed. Had it not,
 * every new recruit would have been welcomed twice.
 */
describe('a workflow built again replaces the one before it', () => {
  const input = sequenceCreate.input.parse({
    name: 'New Recruit Check-In',
    channel: 'email',
    steps: [{ waitHours: 0, subject: 'Welcome', body: 'Welcome to the team, {first_name}.' }],
  });

  it('retires the old sequence and its trigger, and a failed build puts them back', async () => {
    const db = new MemoryDb('org-1', { brandTier: 'unregistered' });
    const ctx = { orgId: 'org-1', db };
    const [first] = await sequenceCreate.apply(ctx, input);
    const oldId = first!.entityId;
    const trigger = await db.insert('triggers', { name: 'Recruit date', sequence_id: oldId, active: true });

    const effects = await sequenceCreate.apply(ctx, input);
    const newId = effects[0]!.entityId;
    const active = await db.selectMany<{ id: string }>('sequences', { name: input.name, active: true });
    expect(active.map((s) => s.id)).toEqual([newId]);
    expect((await db.selectOne<{ active: boolean }>('triggers', { id: trigger.id }))?.active).toBe(false);
    // What was retired is undoable, and is not reported as made.
    expect(effects.filter((e) => e.restore).map((e) => e.entity).sort()).toEqual(['sequences', 'triggers']);

    // The executor's rollback, as it runs it: newest first.
    for (const e of [...effects].reverse()) {
      if (e.restore) await db.update(e.entity, e.entityId, e.restore);
      else await db.deleteById(e.entity, e.entityId);
    }
    const back = await db.selectMany<{ id: string }>('sequences', { name: input.name, active: true });
    expect(back.map((s) => s.id)).toEqual([oldId]);
    expect((await db.selectOne<{ active: boolean }>('triggers', { id: trigger.id }))?.active).toBe(true);
  });

  it('a first build retires nothing', async () => {
    const db = new MemoryDb('org-2', { brandTier: 'unregistered' });
    const effects = await sequenceCreate.apply({ orgId: 'org-2', db }, input);
    expect(effects.some((e) => e.restore)).toBe(false);
  });
});
