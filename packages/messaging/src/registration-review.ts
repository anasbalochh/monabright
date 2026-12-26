import { createHash } from 'node:crypto';
import type { OrgDb } from '@monabright/db';
import {
  alreadySent,
  missingDetails,
  refusedByTwilio,
  termsAccepted,
  type RegistrationRow,
} from './registration-details.js';

/**
 * The person between an agent's details and the carriers.
 *
 * A registration costs money when it is sent and again when it is refused, so
 * someone at Monabright AI looks at each one first (the client's decision, 23
 * December 2026). The agent sends their details for approval; staff approve
 * them or send them back with a reason; the registration job sends only what
 * was approved, exactly as it was approved.
 */

/** JSON with its keys in order, so the same details always read the same. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

/** What an approval is of: the business, the campaign and the cell. */
export const registrationFingerprint = (row: Pick<RegistrationRow, 'payload' | 'mobile_phone'>): string =>
  createHash('sha256')
    .update(canonical({ ...row.payload, mobile: row.mobile_phone ?? null }))
    .digest('hex');

interface ReviewRow {
  decision: 'approved' | 'returned';
  note: string | null;
  fingerprint: string;
  decided_at: string;
}

/** Where a registration stands with Monabright AI. */
export async function registrationReview(
  db: OrgDb,
  row: RegistrationRow,
): Promise<{ approved: boolean; returned: string | null }> {
  const reviews = await db.selectMany<ReviewRow>('registration_reviews', { registration_id: row.id });
  const last = [...reviews].sort((a, b) => b.decided_at.localeCompare(a.decided_at))[0];
  return {
    approved: last?.decision === 'approved' && last.fingerprint === registrationFingerprint(row),
    // Answered once they send it again.
    returned: last?.decision === 'returned' && !row.ready_at ? last.note : null,
  };
}

/** The registration still being prepared, if there is one. */
export async function preparingRegistration(db: OrgDb): Promise<RegistrationRow | null> {
  return (
    (await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'draft' })) ??
    (await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'blocked' }))
  );
}

type Outcome = { ok: true } | { ok: false; error: string };

/** The agent has checked their details and sends them for approval. */
export async function sendForApproval(db: OrgDb, now = new Date()): Promise<Outcome> {
  const row = await preparingRegistration(db);
  if (!row) return { ok: false, error: 'There is no registration to send.' };
  if (row.ready_at) return { ok: true };
  if (refusedByTwilio(row)) return { ok: false, error: 'Correct the detail the carriers could not accept first.' };
  if (missingDetails(row).length) return { ok: false, error: 'A few details are still missing.' };
  if (row.status === 'blocked') return { ok: false, error: row.blocked_on ?? 'Something is still missing.' };
  if (!(await termsAccepted(db))) return { ok: false, error: 'Agree to the account terms first.' };
  await db.update('a2p_registrations', row.id, { ready_at: now.toISOString() });
  return { ok: true };
}

/**
 * Staff's decision, on what was on their screen: `fingerprint` comes back from
 * the page, and one that no longer matches means the agent changed something
 * after it was opened.
 */
export async function reviewRegistration(
  db: OrgDb,
  decision: { approve: true; fingerprint: string } | { approve: false; note: string; fingerprint: string },
  by: string,
): Promise<Outcome> {
  const row = await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'draft' });
  if (!row?.ready_at) return { ok: false, error: 'This agent has nothing waiting for approval.' };
  if (decision.fingerprint !== registrationFingerprint(row)) {
    return { ok: false, error: 'The agent changed something since you opened this page. Check the details again.' };
  }
  await db.insert('registration_reviews', {
    registration_id: row.id,
    decision: decision.approve ? 'approved' : 'returned',
    note: decision.approve ? null : decision.note,
    fingerprint: decision.fingerprint,
    decided_by: by,
    decided_at: new Date().toISOString(),
  });
  if (!decision.approve) await db.update('a2p_registrations', row.id, { ready_at: null });
  return { ok: true };
}

/** Whether the agent can still change what is on file. */
export const canCorrect = (row: RegistrationRow): boolean => !alreadySent(row);
