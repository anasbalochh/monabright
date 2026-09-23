import type { BrandTier, MessageProvider, RegistrationReceipt } from '@monabright/shared';
import type { OrgDb } from '@monabright/db';

/**
 * Carrier registration, and the only code allowed to submit one.
 *
 * Same rule as sendSms: a registrar is an external party, and everything that
 * reaches one goes through here. `a2p.register` in packages/blocks produces
 * the submission and checks it is complete; it has no way to send it, which is
 * what makes it safe for a build to run unattended.
 *
 * What this adds on top of the provider call is the part that has to be right
 * afterwards: a decision from the registrar changes what the business may
 * send, and that has to land on the org where sendSms reads it. A registration
 * approved at the registrar and not written back is a client who is registered
 * and still cannot text.
 */

export interface RegistrationDeps {
  db: OrgDb;
  provider: MessageProvider;
  now?: () => Date;
}

interface RegistrationRow {
  id: string;
  status: string;
  brand_id: string | null;
  campaign_id: string | null;
  payload: unknown;
}

export interface RegistrationOutcome {
  ok: boolean;
  status?: string;
  brandId?: string;
  campaignId?: string;
  assignedTier?: BrandTier;
  reason?: string;
  /** Why nothing happened, when nothing happened. */
  skipped?: string;
}

/**
 * Submits the org's draft registration.
 *
 * Idempotent by status rather than by a key: a row that is already submitted
 * is not submitted again. Duplicate brands at a registrar are not a harmless
 * mistake — they have to be untangled by a human, and a retry loop that
 * created four of them would cost a client their launch window.
 */
export async function submitRegistration(deps: RegistrationDeps): Promise<RegistrationOutcome> {
  const { db, provider } = deps;

  const row = await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'draft' });
  if (!row) {
    return { ok: false, skipped: 'No draft registration to submit. Run a build with a2p.register first.' };
  }

  if (!provider.submitRegistration) {
    return {
      ok: false,
      skipped: `The ${provider.name} provider cannot register a brand. Nothing was sent.`,
    };
  }

  const receipt = await provider.submitRegistration(row.payload);
  await record(db, row.id, receipt, deps.now?.() ?? new Date());
  return { ok: true, ...summarise(receipt) };
}

/**
 * Asks the registrar again about a submission awaiting a decision.
 *
 * Carrier review is days to weeks, so this is the poll. It is deliberately not
 * on the send path: a message being sent is not the moment to discover the
 * registrar is slow today.
 */
export async function refreshRegistration(deps: RegistrationDeps): Promise<RegistrationOutcome> {
  const { db, provider } = deps;

  const row = await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'pending' })
    ?? await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'submitted' });

  if (!row) return { ok: false, skipped: 'Nothing is awaiting a decision.' };
  if (!row.brand_id || !row.campaign_id) {
    return { ok: false, skipped: 'That registration has no registrar id yet.' };
  }
  if (!provider.registrationStatus) {
    return { ok: false, skipped: `The ${provider.name} provider cannot check a registration.` };
  }

  const receipt = await provider.registrationStatus(row.brand_id, row.campaign_id);
  await record(db, row.id, receipt, deps.now?.() ?? new Date());
  return { ok: true, ...summarise(receipt) };
}

const summarise = (r: RegistrationReceipt) => ({
  status: r.status,
  brandId: r.brandId,
  campaignId: r.campaignId,
  ...(r.assignedTier ? { assignedTier: r.assignedTier } : {}),
  ...(r.reason ? { reason: r.reason } : {}),
});

/**
 * Writes a decision down, in both places it has to land.
 *
 * The registration row is the audit trail. The org is what sendSms reads, and
 * it is the one that changes what this business may do — so an approval that
 * updated only the first would leave a registered client unable to text, with
 * every message refused and a record saying everything was fine.
 */
async function record(
  db: OrgDb,
  registrationId: string,
  receipt: RegistrationReceipt,
  now: Date,
): Promise<void> {
  const decided = receipt.status === 'approved' || receipt.status === 'rejected';

  await db.update('a2p_registrations', registrationId, {
    status: receipt.status,
    brand_id: receipt.brandId,
    campaign_id: receipt.campaignId,
    assigned_tier: receipt.assignedTier ?? null,
    rejection_reason: receipt.reason ?? null,
    submitted_at: now.toISOString(),
    decided_at: decided ? now.toISOString() : null,
  });

  if (receipt.status === 'approved') {
    await db.update('orgs', db.orgId, {
      campaign_status: 'approved',
      // The tier the registrar actually granted replaces what the owner
      // claimed. Until this moment every sequence was sized against a guess,
      // and if the granted tier is lower than the claim, sequences built
      // earlier may now exceed it — which is a thing to tell the owner, not a
      // thing to silently paper over.
      ...(receipt.assignedTier ? { brand_tier: receipt.assignedTier } : {}),
    });
    return;
  }

  // Anything else is not permission to send. Written explicitly rather than
  // left alone, so a rejection after an approval takes the permission away.
  await db.update('orgs', db.orgId, {
    campaign_status: receipt.status === 'rejected' ? 'rejected' : 'pending',
  });
}
