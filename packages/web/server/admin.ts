import { orgsWaitingForApproval, registeredAgents, withOrg, type RegisteredAgent } from '@monabright/db';
import {
  allDetails,
  preparingRegistration,
  registrationFingerprint,
  registrationReview,
  registrationSubmitOn,
  resumeTexting,
  reviewRegistration,
  suspendTexting,
  type RegistrationRow,
} from '@monabright/messaging';
import { websiteProblem } from './website.js';

/**
 * Agents' texting, for Monabright AI's own staff.
 *
 * Two jobs. Approving each registration before it costs anything, and pausing
 * one agent: every agent texts under their own registration, so one who texts
 * people without consent can be stopped alone while everyone else carries on.
 * The route in front of this lets only a platform admin through.
 */
export interface WaitingRegistration {
  orgId: string;
  name: string;
  sentAt: string;
  /** Comes back with the decision, so it is made on what was on the screen. */
  fingerprint: string;
  details: { label: string; value: string }[];
  website: string | null;
  /** What our own check of the website found, if anything. */
  websiteProblem: string | null;
  messages: string[];
  description: string;
  optIn: string;
  /** What Twilio charges when it is approved. */
  cost: string;
  /** Why the carriers refused the last attempt, when there was one. */
  lastRejection: string | null;
}

export interface AdminView {
  agents: RegisteredAgent[];
  waiting: WaitingRegistration[];
  /** Off, an approved registration is kept and not sent to the carriers yet. */
  sending: boolean;
}

export async function agentsList(): Promise<AdminView> {
  const [agents, orgIds] = await Promise.all([registeredAgents(), orgsWaitingForApproval()]);
  const waiting = (await Promise.all(orgIds.map(waitingRegistration))).filter((w) => w !== null);
  // Sent and still a draft: either theirs to decide on, or decided already.
  // Both read as "Preparing", so pressing Approve looked as if it had not taken.
  const at = (a: RegisteredAgent): string => {
    if (a.status !== 'draft' || !orgIds.includes(a.orgId)) return a.status;
    return waiting.some((w) => w.orgId === a.orgId) ? 'waiting' : 'queued';
  };
  return { agents: agents.map((a) => ({ ...a, status: at(a) })), waiting, sending: registrationSubmitOn() };
}

async function waitingRegistration(orgId: string): Promise<WaitingRegistration | null> {
  return withOrg(orgId, async (db) => {
    const row = await preparingRegistration(db);
    if (!row?.ready_at || (await registrationReview(db, row)).approved) return null;
    const refused = await db.selectMany<{ rejection_reason: string | null; created_at: string }>('a2p_registrations', {
      status: 'rejected',
    });
    const brand = row.payload?.brand;
    const campaign = row.payload?.campaign;
    const website = brand?.website ?? null;
    return {
      orgId,
      name: brand?.legalName ?? 'Unnamed business',
      sentAt: row.ready_at,
      fingerprint: registrationFingerprint(row),
      details: allDetails(row)
        .filter((d) => d.value && d.key !== 'website')
        .map(({ label, value }) => ({ label, value })),
      website,
      websiteProblem: website ? ((await websiteProblem(website))?.says ?? null) : null,
      messages: Array.isArray(campaign?.sampleMessages) ? campaign.sampleMessages.map(String) : [],
      description: String(campaign?.description ?? ''),
      optIn: String(campaign?.optInDescription ?? ''),
      cost: twilioCost(row),
      lastRejection:
        refused.sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.rejection_reason ?? null,
    };
  });
}

function twilioCost(row: RegistrationRow): string {
  if (row.correcting === 'brand') return 'Nothing for this resend. Twilio reviews a corrected business free, up to three times.';
  if (row.correcting === 'campaign') return 'About $15 again, for a new review of the messages.';
  return 'About $19.50 once, then about $3 a month.';
}

/** Approves a waiting registration, or sends it back with a reason the agent sees. */
export async function decide(
  orgId: string,
  decision: Parameters<typeof reviewRegistration>[1],
  by: string,
): ReturnType<typeof reviewRegistration> {
  return withOrg(orgId, (db) => reviewRegistration(db, decision, by));
}

/** Pauses (with a reason the agent sees) or resumes. False when there is no such agent. */
export async function setSuspended(
  orgId: string,
  change: { suspended: true; reason: string } | { suspended: false },
  by: string,
): Promise<boolean> {
  return withOrg(orgId, async (db) => {
    if (!(await db.selectMany('a2p_registrations', {}, 1)).length) return false;
    if (change.suspended) await suspendTexting(db, change.reason, by);
    else await resumeTexting(db, by);
    return true;
  });
}
