import { claimedTier, type BrandTier } from '@monabright/shared';
import type { OrgDb } from '@monabright/db';
import { toE164 } from './phone.js';
import {
  TWILIO_CHECK_PREFIX,
  kindOf,
  missingDetails,
  termsAccepted,
  type RegistrationRow,
} from './registration-details.js';
import { registrationReview } from './registration-review.js';
import { textingSuspension } from './send.js';

/**
 * Carrier registration, and the only code allowed to submit one.
 *
 * Same rule as sendSms: a registrar is an external party, and everything that
 * reaches one goes through here. `a2p.register` in packages/blocks produces
 * the submission and checks it is complete; it has no way to send it, which is
 * what makes it safe for a build to run unattended.
 *
 * ## The model
 *
 * Each agent is registered as their own business, the way GoHighLevel
 * sub-accounts sit under an agency: their own Twilio sub-account under ours,
 * and inside it their own profile, brand, campaign, Messaging Service and
 * number. What they send goes out under their own registration, one agent's
 * bad traffic cannot get the others suspended, and one agent can be suspended
 * on their own. This is Twilio's preferred setup for a platform ("ISV
 * architecture #1"). The agent pays the Twilio fees.
 *
 * ## Two kinds of registration, decided by `registrationKind`
 *
 * - **Sole Proprietor**, for an agent with no EIN. Twilio texts their own cell
 *   once the brand is approved and nothing goes further until they reply YES.
 *   One campaign (use case SOLE_PROPRIETOR) and one number.
 * - **Low-Volume Standard**, for anyone with an EIN. Secondary vetting is
 *   skipped (it is for high-volume brands and costs extra), and the campaign
 *   is the LOW_VOLUME use case.
 *
 * Either way their profiles are made here, from what they told Sage and what
 * the Texting page in their CRM asks for (see registration-details.ts).
 *
 * ## The order, which is Twilio's
 *
 * 0. Nothing at all until the agent has agreed to the account terms, every
 *    detail is there and Monabright AI has approved exactly those details, and
 *    nothing while Monabright AI has paused them.
 * 1. The agent's sub-account, and their Messaging Service in it.
 * 2. Their two profiles, one per run, because Twilio asks for a pause between
 *    them to surface its own checks.
 * 3. The brand. Once APPROVED (and, for a Sole Proprietor, confirmed from
 *    their cell), the campaign. Twilio refuses a campaign earlier.
 * 4. Once the campaign is VERIFIED, a number near the agent, put on their
 *    service. Only then may the business send.
 *
 * ## After a rejection
 *
 * The next attempt is a new row that says what it corrects. A refused business
 * is corrected inside the same brand, which Twilio reviews again free of
 * charge, three times. A refused campaign is removed and made again, which
 * Twilio charges the vetting for; its free "edit and resubmit" has to be
 * switched on for our account first.
 *
 * One step per run: a scheduled job calls `advanceRegistration` for every org.
 * Carrier review takes days to weeks, so an hourly job is not what anyone
 * waits on.
 *
 * ## Money
 *
 * The brand, the campaign's vetting and the number each cost money. Nothing
 * that writes to Twilio runs unless `submit` is true, which the caller takes
 * from an environment switch that is off unless someone turns it on. Asking
 * about a submission already made is free and always runs.
 */

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export interface Review {
  status: ReviewStatus;
  /** Present when rejected. The single most useful thing for the next attempt. */
  reason?: string;
  /** The throughput tier the registrar granted, when it says. */
  assignedTier?: BrandTier;
}

export interface BrandReview extends Review {
  /**
   * Sole Proprietor only: whether the agent has replied YES to the text on
   * their cell. Twilio's `identity_status` VERIFIED.
   */
  phoneConfirmed?: boolean;
}

export type RegistrationKind = 'sole_proprietor' | 'low_volume';

export interface CampaignSubmission {
  useCase?: unknown;
  description?: unknown;
  optInDescription?: unknown;
  sampleMessages?: unknown;
  privacyUrl?: unknown;
  termsUrl?: unknown;
}

/** The business, as a Sole Proprietor profile needs it. */
export interface SoleProprietor {
  /** Their business name: usually their own name, or a DBA. */
  brandName: string;
  firstName: string;
  lastName: string;
  email: string;
  /** Their contact number, E.164. May be a landline. */
  phone: string;
  /** The cell Twilio texts for confirmation, E.164. Must be a real mobile. */
  mobile: string;
  street: string;
  street2?: string | null;
  city: string;
  state: string;
  postalCode: string;
}

/** A business with an EIN, as its profile needs it. */
export interface RegisteredBusiness {
  legalName: string;
  /** Ours: sole_proprietor, llc, corporation or partnership. */
  entityType: string;
  /** Nine digits, as 12-3456789. */
  ein: string;
  website: string;
  firstName: string;
  lastName: string;
  email: string;
  /** E.164. */
  phone: string;
  /** In their own words: "Owner". */
  businessTitle: string;
  /** One of JOB_POSITIONS, which is Twilio's list. */
  jobPosition: string;
  street: string;
  street2?: string | null;
  city: string;
  state: string;
  postalCode: string;
}

/** A Trust Hub profile made and submitted, or why Twilio would not take it. */
export type ProfileOutcome = { sid: string } | { problem: string };

/** The two bundles a brand is made from. */
export interface ProfileSids {
  customerProfileSid: string;
  a2pProfileSid: string;
}

/** The steps of a registration inside one Twilio account. */
export interface AccountRegistrar {
  createStarterProfile(business: SoleProprietor): Promise<ProfileOutcome>;
  createSoleProprietorBundle(business: SoleProprietor, starterProfileSid: string): Promise<ProfileOutcome>;
  createBusinessProfile(business: RegisteredBusiness): Promise<ProfileOutcome>;
  createBusinessBundle(business: RegisteredBusiness, customerProfileSid: string): Promise<ProfileOutcome>;
  createMessagingService(friendlyName: string): Promise<string>;
  createBrand(input: {
    customerProfileSid: string;
    a2pProfileSid: string;
    kind: RegistrationKind;
  }): Promise<BrandReview & { brandId: string }>;
  brandReview(brandId: string): Promise<BrandReview>;
  /** Puts corrected details into the bundles a refused brand was made from. */
  correctProfiles(
    business: { sole: SoleProprietor } | { registered: RegisteredBusiness },
    profiles: ProfileSids,
  ): Promise<ProfileOutcome>;
  /** Asks for a refused brand to be reviewed again. Free, three times. */
  resubmitBrand(brandId: string): Promise<{ problem: string } | null>;
  /** Sole Proprietor: text the confirmation to their cell again. */
  resendPhoneCode(brandId: string): Promise<void>;
  createCampaign(
    serviceSid: string,
    brandId: string,
    kind: RegistrationKind,
    campaign: CampaignSubmission,
  ): Promise<Review & { campaignId: string }>;
  campaignReview(serviceSid: string, campaignId: string): Promise<Review>;
  /** Takes a refused campaign off the service, so another can be put on it. */
  deleteCampaign(serviceSid: string, campaignId: string): Promise<void>;
  buyNumber(near: { areaCode: string | null; state: string | null }): Promise<{
    sid: string;
    phoneNumber: string;
  }>;
  attachNumber(serviceSid: string, numberSid: string): Promise<void>;
}

/** A carrier account that can hold one sub-account per agent. */
export interface Registrar {
  /**
   * The agent's own sub-account, found by its name if an earlier run made it,
   * created otherwise. Creating one is free.
   */
  openAccount(friendlyName: string): Promise<string>;
  /** Everything else, inside one account. */
  inAccount(accountSid: string): AccountRegistrar;
}

export interface RegistrationDeps {
  db: OrgDb;
  registrar: Registrar;
  /** Whether steps that write to the carrier may run. Off unless switched on. */
  submit: boolean;
  now?: () => Date;
}

export interface RegistrationOutcome {
  ok: boolean;
  /** What this run did, when it did something. */
  step?: 'account' | 'profile' | 'brand' | 'campaign' | 'number' | 'checked';
  status?: string;
  reason?: string;
  /** Why nothing happened, when nothing happened. */
  skipped?: string;
}

/** The environment switch for steps that cost money. */
export const registrationSubmitOn = (): boolean =>
  (process.env.A2P_SUBMIT ?? '').trim().toLowerCase() === 'on';

const OFF =
  'Automatic submission is switched off (A2P_SUBMIT), so nothing was sent to Twilio.';

/**
 * The name the agent's sub-account carries in Twilio. Stable, because it is
 * how an earlier run's sub-account is found again: a run that created one and
 * stopped before recording it must not create a second.
 */
export const subaccountName = (orgId: string): string => `Sage agent ${orgId}`;

/**
 * Moves this org's registration on by one step, if one is due.
 *
 * Idempotent by status: a row only ever moves forward, and each step records
 * what it created before the next can run, so a retry after a failure picks up
 * where it stopped rather than creating a second brand or buying a second
 * number.
 */
export async function advanceRegistration(deps: RegistrationDeps): Promise<RegistrationOutcome> {
  try {
    const outcome = await nextStep(deps);
    if (outcome.ok) await noteStuck(deps.db, null);
    return outcome;
  } catch (err) {
    // The reason is worth more than a second error about writing it down.
    await noteStuck(deps.db, err instanceof Error ? err.message : String(err)).catch(() => {});
    throw err;
  }
}

/**
 * Why a registration has stopped, for staff: a refused key, no balance, an
 * outage. It was only in the log of a job nobody watches, so an approved
 * registration could stand still for days looking as if it were on its way.
 * Tried again every hour, and cleared by the first step that goes through.
 */
async function noteStuck(db: OrgDb, why: string | null): Promise<void> {
  const row = await live(db);
  if (!row || (row.blocked_on ?? null) === why) return;
  await db.update('a2p_registrations', row.id, { blocked_on: why?.slice(0, 500) ?? null });
}

async function nextStep(deps: RegistrationDeps): Promise<RegistrationOutcome> {
  const { db, registrar, submit } = deps;
  const now = () => (deps.now?.() ?? new Date()).toISOString();

  const row = await live(db);
  if (!row) return { ok: false, skipped: 'No registration to move on.' };
  if (row.status === 'approved') return { ok: false, skipped: 'Already approved.' };
  // Paused by us: nothing more is bought or sent in for them until it is lifted.
  if (await textingSuspension(db)) return { ok: false, skipped: 'This agent’s texting is suspended.' };

  const kind = kindOf(row);

  // ---- 1-3. Draft: the account, the profiles, then the brand.
  if (row.status === 'draft') {
    const missing = missingDetails(row);
    if (missing.length) {
      return { ok: false, skipped: `Waiting for the agent to fill in: ${missing.join(', ')}.` };
    }
    if (!(await termsAccepted(db))) {
      return { ok: false, skipped: 'Waiting for the agent to agree to the account terms.' };
    }
    if (!(await registrationReview(db, row)).approved) {
      return { ok: false, skipped: 'Waiting for Monabright AI to approve this registration.' };
    }
    if (!submit) return { ok: false, skipped: OFF };
    if (row.correcting && row.brand_id) return correct(db, registrar, row, now());

    // 1. Their own sub-account, and their Messaging Service in it.
    let accountSid = row.subaccount_sid;
    if (!accountSid) {
      accountSid = await registrar.openAccount(subaccountName(db.orgId));
      await db.update('a2p_registrations', row.id, { subaccount_sid: accountSid });
    }
    const account = registrar.inAccount(accountSid);

    // Both free, and both needed before anything else: the profiles are made
    // inside the sub-account, and the campaign goes on the service.
    if (!row.messaging_service_sid) {
      const name = row.payload?.brand?.legalName || `Agent ${db.orgId.slice(0, 8)}`;
      const serviceSid = await account.createMessagingService(String(name).slice(0, 64));
      await db.update('a2p_registrations', row.id, { messaging_service_sid: serviceSid });
    }

    // 2. Their profiles.
    if (!row.customer_profile_sid || !row.a2p_profile_sid) {
      const first = row.customer_profile_sid;
      const made =
        kind === 'sole_proprietor'
          ? first
            ? await account.createSoleProprietorBundle(soleProprietor(row), first)
            : await account.createStarterProfile(soleProprietor(row))
          : first
            ? await account.createBusinessBundle(registeredBusiness(row), first)
            : await account.createBusinessProfile(registeredBusiness(row));
      if ('problem' in made) return hold(db, row.id, made.problem);
      await db.update('a2p_registrations', row.id, {
        [first ? 'a2p_profile_sid' : 'customer_profile_sid']: made.sid,
      });
      return { ok: true, step: 'profile', status: 'draft' };
    }

    // 3. The brand.
    if (row.brand_id) {
      // A brand from an earlier run that stopped before writing its status.
      // It is reviewed once and reused, never created twice.
      await db.update('a2p_registrations', row.id, { status: 'submitted' });
      await db.update('orgs', db.orgId, { campaign_status: 'pending' });
      return { ok: true, step: 'brand', status: 'submitted' };
    }

    const brand = await account.createBrand({
      customerProfileSid: row.customer_profile_sid,
      a2pProfileSid: row.a2p_profile_sid,
      kind,
    });
    await db.update('a2p_registrations', row.id, { brand_id: brand.brandId, submitted_at: now() });
    if (brand.status === 'rejected') return reject(db, row.id, brand.reason, now(), 'brand');

    await db.update('a2p_registrations', row.id, { status: 'submitted' });
    await db.update('orgs', db.orgId, { campaign_status: 'pending' });
    return { ok: true, step: 'brand', status: 'submitted' };
  }

  const account = registrar.inAccount(accountOf(row));

  // ---- 3. Submitted: the brand is in review; the campaign follows approval.
  if (row.status === 'submitted' && row.brand_id) {
    const review = await account.brandReview(row.brand_id);
    if (review.status === 'rejected') return reject(db, row.id, review.reason, now(), 'brand');
    if (review.status !== 'approved') return { ok: true, step: 'checked', status: 'submitted' };

    if (kind === 'sole_proprietor' && !row.phone_confirmed_at) {
      if (!review.phoneConfirmed) {
        // Twilio texts the cell itself the moment the brand is approved; this
        // only notes when, so the agent can be told and offered a resend.
        if (!row.phone_code_sent_at) {
          await db.update('a2p_registrations', row.id, { phone_code_sent_at: now() });
        }
        return {
          ok: true,
          step: 'checked',
          status: 'submitted',
          skipped: 'Waiting for the agent to reply YES to the text on their cell.',
        };
      }
      await db.update('a2p_registrations', row.id, { phone_confirmed_at: now() });
    }

    if (!submit) return { ok: false, skipped: OFF };
    if (!row.messaging_service_sid) {
      return { ok: false, skipped: 'The brand is approved but this registration has no Messaging Service.' };
    }

    const campaign = await account.createCampaign(
      row.messaging_service_sid,
      row.brand_id,
      kind,
      row.payload?.campaign ?? {},
    );
    await db.update('a2p_registrations', row.id, { campaign_id: campaign.campaignId, status: 'pending' });
    if (campaign.status === 'rejected') return reject(db, row.id, campaign.reason, now(), 'campaign');
    return { ok: true, step: 'campaign', status: 'pending' };
  }

  // ---- 4. Pending: the campaign is in review; the number follows approval.
  if (row.status === 'pending' && row.campaign_id && row.messaging_service_sid) {
    const review = await account.campaignReview(row.messaging_service_sid, row.campaign_id);
    if (review.status === 'rejected') return reject(db, row.id, review.reason, now(), 'campaign');
    if (review.status !== 'approved') return { ok: true, step: 'checked', status: 'pending' };
    if (!submit) return { ok: false, skipped: OFF };

    let numberSid = row.phone_number_sid;
    if (!numberSid) {
      const org = await db.selectOne<{ contact_phone: string | null; state: string | null }>('orgs', {
        id: db.orgId,
      });
      const bought = await account.buyNumber({
        areaCode: areaCodeOf(org?.contact_phone),
        state: org?.state ?? null,
      });
      numberSid = bought.sid;
      // Recorded before the attach: a number is billed monthly, and a retry
      // that bought another would be a second bill for nothing.
      await db.update('a2p_registrations', row.id, {
        phone_number_sid: bought.sid,
        phone_number: bought.phoneNumber,
      });
    }

    await account.attachNumber(row.messaging_service_sid, numberSid);
    // The tier this registration is: what the send gate's daily cap is read
    // from. Twilio does not report one for these two kinds; they are fixed.
    const tier: BrandTier =
      review.assignedTier ?? claimedTier(row.payload?.brand?.entityType, row.payload?.brand?.ein);
    await db.update('a2p_registrations', row.id, {
      number_attached_at: now(),
      status: 'approved',
      decided_at: now(),
      assigned_tier: tier,
    });
    // Permission to send, written where sendSms reads it, and only now: an
    // approved campaign with no number on the service cannot deliver anything.
    await db.update('orgs', db.orgId, { campaign_status: 'approved', brand_tier: tier });
    return { ok: true, step: 'number', status: 'approved' };
  }

  return { ok: false, skipped: `Nothing to do for a registration that is ${row.status}.` };
}

/**
 * Texts the confirmation to a Sole Proprietor's cell again, when the agent
 * asks. Twilio sends the first one itself and each is valid for 24 hours.
 * Limited to one every ten minutes, so a double click is not two texts.
 */
export async function resendPhoneCode(
  deps: Omit<RegistrationDeps, 'submit'>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { db, registrar } = deps;
  const now = deps.now?.() ?? new Date();
  const row = await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'submitted' });
  if (!row?.brand_id || kindOf(row) !== 'sole_proprietor') {
    return { ok: false, error: 'There is no confirmation text waiting for you.' };
  }
  if (row.phone_confirmed_at) return { ok: false, error: 'Your number is already confirmed.' };
  if (!row.phone_code_sent_at) {
    return { ok: false, error: 'The carriers have not sent the confirmation text yet. It goes out once your business is approved.' };
  }
  if (now.getTime() - Date.parse(row.phone_code_sent_at) < 10 * 60_000) {
    return { ok: false, error: 'A text was sent in the last ten minutes. Please give it a few minutes to arrive.' };
  }
  await registrar.inAccount(accountOf(row)).resendPhoneCode(row.brand_id);
  await db.update('a2p_registrations', row.id, { phone_code_sent_at: now.toISOString() });
  return { ok: true };
}

/** The refused part put right, and back in review. See "After a rejection". */
async function correct(
  db: OrgDb,
  registrar: Registrar,
  row: RegistrationRow,
  at: string,
): Promise<RegistrationOutcome> {
  const account = registrar.inAccount(accountOf(row));
  const brandId = row.brand_id!;

  if (row.correcting === 'campaign') {
    if (row.campaign_id && row.messaging_service_sid) {
      await account.deleteCampaign(row.messaging_service_sid, row.campaign_id);
    }
  } else if ((await account.brandReview(brandId)).status === 'rejected') {
    // Asked first, because a run that stopped after resubmitting must not do
    // it again: there are only three.
    const fixed = await account.correctProfiles(
      kindOf(row) === 'sole_proprietor' ? { sole: soleProprietor(row) } : { registered: registeredBusiness(row) },
      { customerProfileSid: row.customer_profile_sid ?? '', a2pProfileSid: row.a2p_profile_sid ?? '' },
    );
    if ('problem' in fixed) return hold(db, row.id, fixed.problem);
    const refused = await account.resubmitBrand(brandId);
    if (refused) return hold(db, row.id, refused.problem);
  }

  await db.update('a2p_registrations', row.id, {
    status: 'submitted',
    submitted_at: at,
    correcting: null,
    campaign_id: null,
  });
  await db.update('orgs', db.orgId, { campaign_status: 'pending' });
  return { ok: true, step: 'brand', status: 'submitted' };
}

/** The account a registration lives in: its own sub-account, or ours for one made before them. */
function accountOf(row: Pick<RegistrationRow, 'subaccount_sid'>): string {
  return row.subaccount_sid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
}

/** What every profile needs, from a row whose details are complete (missingDetails). */
function person(row: RegistrationRow) {
  const b = row.payload?.brand ?? {};
  const [firstName = '', ...rest] = String(b.contactName ?? '').trim().split(/\s+/);
  return {
    firstName,
    lastName: rest.join(' '),
    email: String(b.email ?? '').trim(),
    phone: toE164(b.phone) ?? '',
    street: String(b.addressLine1 ?? '').trim(),
    street2: b.addressLine2 ?? null,
    city: String(b.city ?? '').trim(),
    state: String(b.state ?? '').trim().toUpperCase(),
    postalCode: String(b.postalCode ?? '').trim(),
  };
}

function soleProprietor(row: RegistrationRow): SoleProprietor {
  const b = row.payload?.brand ?? {};
  return {
    ...person(row),
    brandName: String(b.legalName || b.contactName).trim(),
    mobile: toE164(row.mobile_phone) ?? '',
  };
}

function registeredBusiness(row: RegistrationRow): RegisteredBusiness {
  const b = row.payload?.brand ?? {};
  return {
    ...person(row),
    legalName: String(b.legalName ?? '').trim(),
    entityType: String(b.entityType ?? ''),
    ein: String(b.ein ?? '').replace(/\D/g, '').replace(/^(\d{2})(\d{7})$/, '$1-$2'),
    website: String(b.website ?? '').trim(),
    businessTitle: String(b.businessTitle ?? '').trim(),
    jobPosition: String(b.jobPosition ?? '').trim(),
  };
}

/** The one registration that is still going somewhere. */
async function live(db: OrgDb): Promise<RegistrationRow | null> {
  for (const status of ['pending', 'submitted', 'draft', 'approved']) {
    const row = await db.selectOne<RegistrationRow>('a2p_registrations', { status });
    if (row) return row;
  }
  return null;
}

/**
 * A detail Twilio would not take, before anything was paid for. The row is
 * held with Twilio's own words, which the agent sees, rather than retried
 * every hour into the same refusal.
 */
async function hold(db: OrgDb, id: string, problem: string): Promise<RegistrationOutcome> {
  const says = problem.startsWith(TWILIO_CHECK_PREFIX) ? problem : `${TWILIO_CHECK_PREFIX}${problem}`;
  await db.update('a2p_registrations', id, { status: 'blocked', blocked_on: says, ready_at: null });
  return { ok: true, step: 'profile', status: 'blocked', reason: says };
}

/**
 * A rejection, written where it has to land.
 *
 * On the registration, because three weeks later "what did they object to" is
 * the question; and on the org, because that is what sendSms reads — a
 * rejection after an earlier approval has to take the permission away.
 */
async function reject(
  db: OrgDb,
  id: string,
  reason: string | undefined,
  at: string,
  step: 'brand' | 'campaign',
): Promise<RegistrationOutcome> {
  await db.update('a2p_registrations', id, {
    status: 'rejected',
    rejection_reason: reason ?? `The ${step} was not approved, and no reason was given.`,
    decided_at: at,
  });
  await db.update('orgs', db.orgId, { campaign_status: 'rejected' });
  return { ok: true, step, status: 'rejected', ...(reason ? { reason } : {}) };
}

/** "+12145550101" → "214". US numbers only, which is what 10DLC covers. */
function areaCodeOf(phone: string | null | undefined): string | null {
  const digits = String(phone ?? '').replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return national.length === 10 ? national.slice(0, 3) : null;
}
