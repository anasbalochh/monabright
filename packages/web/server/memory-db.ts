import { randomUUID } from 'node:crypto';
import type { BusinessDetails, OrgScopedDb } from '@monabright/shared';

/** The business facts the live path copies onto the org from the Diagnosis. */
type BusinessSeed = Partial<BusinessDetails>;

/**
 * An in-memory OrgScopedDb, for demo mode only.
 *
 * This is the narrow interface build actions are given — the same one the
 * real executor hands them — so an action's body runs here unmodified. That
 * matters more than it sounds: it means the consent clause check and the
 * sending ceiling check in packages/blocks execute for real in demo mode, and
 * a plan that would be refused against a real database is refused here too.
 *
 * It is not a database. It has no RLS, no persistence, and it is never
 * reachable from live mode.
 */
export class MemoryDb implements OrgScopedDb {
  readonly tables = new Map<string, Map<string, Record<string, unknown>>>();

  constructor(readonly orgId: string, seed: { brandTier: string; business?: BusinessSeed }) {
    /**
     * The org row, as the live path would have written it.
     *
     * brand_tier alone used to be enough, because sequence.create was the only
     * action that read the org. It is not any more — a2p.register reads the
     * legal name, the registered address and the contact details, which live
     * mode copies onto the org from the approved Diagnosis in syncLiveOrg().
     *
     * Demo mode had no equivalent, so the demo org was a stub with a tier on
     * it. That is a fidelity gap in its own right: the README promises this
     * path behaves as production does, and an action reading a column the demo
     * never fills fails here for a reason that has nothing to do with the
     * plan.
     */
    const b = seed.business;
    this.table('orgs').set(orgId, {
      id: orgId,
      brand_tier: seed.brandTier,
      campaign_status: 'none',
      legal_name: b?.legalName ?? null,
      entity_type: b?.entityType ?? null,
      ein: b?.ein ?? null,
      address_line1: b?.addressLine1 ?? null,
      address_line2: b?.addressLine2 ?? null,
      city: b?.city ?? null,
      state: b?.state ?? null,
      postal_code: b?.postalCode ?? null,
      website: b?.website ?? null,
      contact_name: b?.contactName ?? null,
      contact_email: b?.email ?? null,
      contact_phone: b?.phone ?? null,
    });
  }

  private table(name: string): Map<string, Record<string, unknown>> {
    let t = this.tables.get(name);
    if (!t) this.tables.set(name, (t = new Map()));
    return t;
  }

  async insert<T extends Record<string, unknown>>(table: string, row: T): Promise<{ id: string }> {
    const id = randomUUID();
    this.table(table).set(id, { ...row, id, org_id: this.orgId });
    return { id };
  }

  async insertMany<T extends Record<string, unknown>>(
    table: string,
    rows: T[],
  ): Promise<{ id: string }[]> {
    return Promise.all(rows.map((r) => this.insert(table, r)));
  }

  async selectOne<T>(table: string, match: Record<string, unknown>): Promise<T | null> {
    for (const row of this.table(table).values()) {
      if (Object.entries(match).every(([k, v]) => row[k] === v)) return row as T;
    }
    return null;
  }

  async selectMany<T>(table: string, match: Record<string, unknown>): Promise<T[]> {
    return [...this.table(table).values()].filter((row) =>
      Object.entries(match).every(([k, v]) => row[k] === v),
    ) as T[];
  }

  async update(table: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const row = this.table(table).get(id);
    if (row) this.table(table).set(id, { ...row, ...patch });
  }

  async deleteById(table: string, id: string): Promise<void> {
    this.table(table).delete(id);
  }

  /** What was created, for the "here is what I built" screen. */
  summary(): { table: string; count: number }[] {
    return [...this.tables]
      .filter(([name]) => name !== 'orgs')
      .map(([table, rows]) => ({ table, count: rows.size }))
      .sort((a, b) => a.table.localeCompare(b.table));
  }
}
