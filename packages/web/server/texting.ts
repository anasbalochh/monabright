import { answerTextingQuestion } from '@monabright/agents';
import { prepareRegistration } from '@monabright/blocks';
import { withOrg, type OrgDb } from '@monabright/db';
import {
  acceptTerms,
  allDetails,
  canCorrect,
  detailFields,
  ownWebsite,
  preparingRegistration,
  refusedByTwilio,
  registrationReview,
  resendPhoneCode,
  saveRegistrationDetails,
  sendForApproval,
  termsAccepted,
  textingSuspension,
  type AcceptedBy,
  type DetailField,
  type Registrar,
  type RegistrationRow,
} from '@monabright/messaging';
import { AGENT_TERMS_TEXT, ALERT_PRIVACY_URL, ALERT_TERMS_URL } from '@monabright/shared';
import { websiteProblem } from './website.js';

/**
 * The Texting page: an agent's carrier registration, start to finish.
 *
 * The agent gives the details one at a time, checks them and sends them for
 * approval. Monabright AI approves (admin.ts), the hourly job takes it to the
 * carriers (messaging/registration.ts), and this says where it has got to.
 */
export interface TextingStatus {
  state:
    | 'not_set_up'
    /** Details to give, or to correct when `detail` says what was refused. */
    | 'needs_details'
    /** Waiting on something only their CRM can supply. */
    | 'on_hold'
    /** Everything is there: theirs to check and send. */
    | 'ready'
    | 'in_approval'
    /** Approved by Monabright AI, and next in line for the carriers. */
    | 'queued'
    | 'waiting'
    | 'confirm_phone'
    | 'rejected'
    | 'suspended'
    | 'live';
  /** What it is waiting on, or why it was sent back, rejected or suspended. */
  detail: string | null;
  /** Why the carriers refused the last attempt, while this one is being corrected. */
  refused: string | null;
  /** No carrier is connected yet: texts are recorded, not sent. */
  testMode: boolean;
  /** The cell an agent with no EIN is confirmed on, once given. */
  mobile: string | null;
  /** They have replied YES on it. */
  phoneConfirmed: boolean;
  /** What the agent still has to give, in the order it is asked. */
  fields: DetailField[];
  /** Everything on file, to check. */
  details: DetailField[];
  /** Whether what is on file can still be changed. */
  editable: boolean;
  /** What the assistant wrote for the carriers, from the agent's own follow-ups and form. */
  campaign: TextingCampaign | null;
  /** The account terms, when this account has not agreed to them yet. */
  terms: AccountTerms | null;
}

/** The campaign as the carriers will read it. */
export interface TextingCampaign {
  description: string;
  messages: string[];
  optIn: string;
  /** Pages Sage hosts for this agent. Empty until a lead form is built. */
  privacyUrl: string;
  termsUrl: string;
}

/** The words beside the box, and where the two documents are. */
export interface AccountTerms {
  text: string;
  termsUrl: string;
  privacyUrl: string;
}

export const ACCOUNT_TERMS: AccountTerms = {
  text: AGENT_TERMS_TEXT,
  termsUrl: ALERT_TERMS_URL,
  privacyUrl: ALERT_PRIVACY_URL,
};

export const NOT_SET_UP: TextingStatus = {
  state: 'not_set_up',
  detail: null,
  refused: null,
  testMode: true,
  mobile: null,
  phoneConfirmed: false,
  fields: [],
  details: [],
  editable: false,
  campaign: null,
  terms: null,
};

type StoredRegistration = RegistrationRow & { rejection_reason: string | null; created_at: string };

export async function textingStatusFor(orgId: string, realCarrier: boolean): Promise<TextingStatus> {
  return withOrg(orgId, async (db) => {
    const [org, rows, suspension, agreed] = await Promise.all([
      db.selectOne<{ campaign_status: string | null; contact_phone: string | null }>('orgs', { id: orgId }),
      db.selectMany<StoredRegistration>('a2p_registrations', {}),
      textingSuspension(db),
      termsAccepted(db),
    ]);
    const [latest, last] = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
    const preparing = latest?.status === 'draft' || latest?.status === 'blocked';
    const base = {
      refused: preparing && !latest?.ready_at && last?.status === 'rejected' ? last.rejection_reason : null,
      testMode: !realCarrier,
      mobile: latest?.mobile_phone ?? null,
      phoneConfirmed: Boolean(latest?.phone_confirmed_at),
      fields: latest ? detailFields(latest, org?.contact_phone ?? null) : [],
      details: latest ? allDetails(latest) : [],
      editable: Boolean(latest && canCorrect(latest)),
      campaign: campaignOf(latest),
      terms: preparing && !agreed ? ACCOUNT_TERMS : null,
    };
    const status = (state: TextingStatus['state'], detail: string | null = null): TextingStatus => ({
      state,
      detail,
      ...base,
    });

    if (suspension) return status('suspended', suspension.reason);
    if (org?.campaign_status === 'approved') return status('live');
    switch (latest?.status) {
      case 'blocked':
      case 'draft': {
        if (refusedByTwilio(latest)) return status('needs_details', latest.blocked_on);
        const review = await registrationReview(db, latest);
        if (base.fields.length) return status('needs_details', review.returned);
        if (latest.status === 'blocked') return status('on_hold', latest.blocked_on ?? null);
        if (review.approved) return status('queued');
        return latest.ready_at ? status('in_approval') : status('ready', review.returned);
      }
      case 'submitted':
        return latest.phone_code_sent_at && !latest.phone_confirmed_at ? status('confirm_phone') : status('waiting');
      case 'pending':
        return status('waiting');
      case 'rejected':
        return status('rejected', latest.rejection_reason);
      case 'approved':
        return status('live');
      default:
        return status('not_set_up');
    }
  });
}

function campaignOf(row: RegistrationRow | undefined): TextingCampaign | null {
  const campaign = row?.payload?.campaign;
  if (!campaign) return null;
  return {
    description: String(campaign.description ?? ''),
    messages: Array.isArray(campaign.sampleMessages) ? campaign.sampleMessages.map(String) : [],
    optIn: String(campaign.optInDescription ?? ''),
    privacyUrl: String(campaign.privacyUrl ?? ''),
    termsUrl: String(campaign.termsUrl ?? ''),
  };
}

type Outcome = { ok: true } | { ok: false; error: string };

/**
 * Starts a registration, looks again at one that was waiting on the CRM, or
 * opens a new attempt after the carriers refused the last one.
 */
export async function startTexting(orgId: string): Promise<Outcome> {
  return withOrg(orgId, async (db) => {
    await prepareRegistration(db, orgId);
    return { ok: true };
  });
}

/** What the agent typed on the page, and their agreement to the terms if it was asked for. */
export async function saveTextingDetails(
  orgId: string,
  input: { details?: unknown; acceptTerms?: unknown },
  by: AcceptedBy,
): Promise<Outcome> {
  return withOrg(orgId, async (db) => {
    if (input.acceptTerms === true) await acceptTerms(db, by);
    const details = input.details as Record<string, unknown> | undefined;
    if (!details || typeof details !== 'object' || !Object.keys(details).length) return { ok: true };
    const dead = 'website' in details ? await deadWebsite(String(details.website ?? '')) : null;
    if (dead) return { ok: false, error: dead };
    const saved = await saveRegistrationDetails(db, details);
    // What the carriers are told about the business opens with its name.
    if (saved.ok && 'legalName' in details) await prepareRegistration(db, orgId);
    return saved;
  });
}

/** The details checked and sent to Monabright AI. */
export async function sendTexting(orgId: string, input: { acceptTerms?: unknown }, by: AcceptedBy): Promise<Outcome> {
  return withOrg(orgId, async (db: OrgDb) => {
    if (input.acceptTerms === true) await acceptTerms(db, by);
    // Looked at again: it may have gone down since it was typed.
    const row = await preparingRegistration(db);
    const dead = await deadWebsite(row?.payload?.brand?.website ?? '');
    return dead ? { ok: false, error: dead } : sendForApproval(db);
  });
}

/** Why this website cannot be sent, when that is certain. A badly typed one is for the save to refuse. */
async function deadWebsite(typed: string): Promise<string | null> {
  const url = ownWebsite(typed);
  const problem = url ? await websiteProblem(url) : null;
  return problem?.sure ? problem.says : null;
}

/** The confirmation text, sent to the agent's cell again at their asking. */
export async function resendTextingCode(orgId: string, registrar: Registrar) {
  return withOrg(orgId, (db) => resendPhoneCode({ db, registrar }));
}

/** A question about the registration, answered with where theirs stands. The EIN is not sent. */
export async function askAboutTexting(orgId: string, question: string): Promise<string> {
  const status = await textingStatusFor(orgId, true);
  const given = (key: string) => status.details.find((d) => d.key === key)?.value;
  return withOrg(orgId, (db) =>
    answerTextingQuestion({
      db,
      question,
      situation: [
        `Stage: ${status.state}.`,
        status.detail ? `What it says on their page: ${status.detail}` : '',
        status.refused ? `Why the carriers refused the last attempt: ${status.refused}` : '',
        given('entityType') ? `Type of business: ${given('entityType')}, ${given('ein') ? 'with' : 'without'} an EIN.` : '',
        status.fields.length ? `Still to give: ${status.fields.map((f) => f.label).join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }),
  );
}
