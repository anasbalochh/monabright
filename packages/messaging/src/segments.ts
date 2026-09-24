import type { OrgDb } from '@monabright/db';

/**
 * Turning a saved filter into the people it means.
 *
 * The filter language is deliberately small — a stage, a source, one custom
 * field, and the inverse of that field. Every clause is something the product
 * already knows for certain about a contact. A richer language would let a
 * build write a segment the data cannot answer, and an empty segment on a
 * holiday morning looks exactly like a bug.
 */

export interface SegmentFilters {
  /** Currently at this pipeline stage, by name. */
  stage?: string;
  /** contacts.source starts with this — "form:" catches every hosted form. */
  source?: string;
  /** A field the build defined, equal to a value. */
  custom?: { key: string; equals: string };
  /** The same field NOT equal to it — "everyone who is not an agent". */
  notCustom?: { key: string; equals: string };
}

interface ContactRow {
  id: string;
  source: string | null;
  custom: Record<string, unknown> | null;
}

interface StageRow {
  id: string;
  name: string;
}

interface OpportunityRow {
  contact_id: string;
  stage_id: string;
}

/**
 * The contact ids a segment selects.
 *
 * A segment with no filters at all is every contact, and that is the honest
 * reading of an empty filter rather than a mistake — but it is also why
 * `trigger.create` makes the build say who a recurring send is for.
 */
export async function resolveSegment(
  db: OrgDb,
  filters: SegmentFilters,
): Promise<string[]> {
  const contacts = await db.selectMany<ContactRow>('contacts', {});
  let ids = contacts.map((c) => c.id);

  if (filters.stage) {
    /**
     * Where a lead is now, not where they have been.
     *
     * Read through opportunities rather than kept on the contact, because a
     * person can be in a pipeline more than once — last year's enquiry and
     * this year's — and "currently at Client" has to mean one of their
     * opportunities is there, not that any of them ever was.
     */
    const stages = await db.selectMany<StageRow>('stages', {});
    const wanted = new Set(
      stages.filter((s) => s.name === filters.stage).map((s) => s.id),
    );

    if (!wanted.size) {
      // A stage that does not exist selects nobody. Saying so beats quietly
      // selecting everybody, which is what an ignored filter would do.
      return [];
    }

    const opportunities = await db.selectMany<OpportunityRow>('opportunities', {});
    const atStage = new Set(
      opportunities.filter((o) => wanted.has(o.stage_id)).map((o) => o.contact_id),
    );
    ids = ids.filter((id) => atStage.has(id));
  }

  const byId = new Map(contacts.map((c) => [c.id, c]));

  if (filters.source) {
    const prefix = filters.source;
    ids = ids.filter((id) => (byId.get(id)?.source ?? '').startsWith(prefix));
  }

  if (filters.custom) {
    const { key, equals } = filters.custom;
    ids = ids.filter((id) => String(byId.get(id)?.custom?.[key] ?? '') === equals);
  }

  if (filters.notCustom) {
    const { key, equals } = filters.notCustom;
    ids = ids.filter((id) => String(byId.get(id)?.custom?.[key] ?? '') !== equals);
  }

  return ids;
}

/** A segment by name, for a trigger that names one. */
export async function segmentByName(
  db: OrgDb,
  name: string,
): Promise<{ id: string; filters: SegmentFilters } | null> {
  const row = await db.selectOne<{ id: string; filters: SegmentFilters | null }>('segments', {
    name,
  });
  return row ? { id: row.id, filters: row.filters ?? {} } : null;
}
