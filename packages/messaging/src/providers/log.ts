import type { MessageProvider, OutboundMessage, OwnerNotice } from '@monabright/shared';
import type {
  AccountRegistrar,
  BrandReview,
  ProfileOutcome,
  Registrar,
  RegistrationKind,
  Review,
} from '../registration.js';

/**
 * The provider used until Twilio lands.
 *
 * This is not a mock. Every check in sendSms() runs for real against it —
 * consent, STOP, quiet hours, caps. Messages record as "simulated" and, until
 * a campaign is approved, correctly refuse with campaign_not_approved.
 *
 * Swapping in TwilioProvider changes this one file and nothing above it.
 */
export class LogProvider implements MessageProvider, Registrar, AccountRegistrar {
  readonly name = 'log';

  constructor(
    /** Lets a test or a staging org pretend registration came through. */
    private readonly status: 'none' | 'pending' | 'approved' | 'rejected' = 'none',
  ) {}

  async send(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }> {
    // Body is deliberately not logged: it can contain a client's personal
    // details, and logs are the easiest place to leak them from.
    console.info('[sms:simulated]', {
      orgId: msg.orgId,
      contactId: msg.contactId,
      kind: msg.kind,
      bytes: msg.body.length,
    });
    return { providerId: `sim_${msg.idempotencyKey}`, simulated: true };
  }

  async sendEmail(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }> {
    // Same discretion as the SMS path: never log the body, and never log the
    // subject either — a subject line routinely carries a client's name.
    console.info('[email:simulated]', {
      orgId: msg.orgId,
      contactId: msg.contactId,
      kind: msg.kind,
      bytes: msg.body.length,
    });
    return { providerId: `sim_${msg.idempotencyKey}`, simulated: true };
  }

  async sendNotice(notice: OwnerNotice): Promise<{ providerId: string; simulated: boolean }> {
    console.info('[notice:simulated]', { orgId: notice.orgId, contactId: notice.contactId, bytes: notice.body.length });
    return { providerId: `sim_${notice.idempotencyKey}`, simulated: true };
  }

  async campaignStatus(): Promise<'none' | 'pending' | 'approved' | 'rejected'> {
    return this.status;
  }

  /**
   * A registrar that answers immediately.
   *
   * The point of implementing it here rather than letting dev set a status by
   * hand: the way you get a sendable org in development becomes the same
   * sequence of steps it is in production — build, service, brand, campaign,
   * number, decision written back, send. An env var that made sendSms skip its
   * campaign check was a different code path for dev than for real clients,
   * and different code paths are where surprises live.
   *
   * What it does not simulate is the wait. Carrier review is one to three
   * weeks, and that is the part nothing can stand in for.
   */
  private review(): Review {
    // The status this provider was constructed with, so a dev or a test can
    // exercise pending and rejected as easily as approved. Defaults to the
    // one that is true of a brand nobody has reviewed yet.
    const status = this.status === 'none' ? 'pending' : this.status;
    return {
      status,
      ...(status === 'rejected' ? { reason: 'Simulated rejection. Set CAMPAIGN_STATUS to change this.' } : {}),
    };
  }

  /** The agent's sub-account, named after the org so a rerun finds the same one. */
  async openAccount(friendlyName: string): Promise<string> {
    console.info('[a2p:simulated] sub-account', { friendlyName });
    return `sim_account_${slug(friendlyName)}`;
  }

  /** One simulated account is as good as another: every step answers the same. */
  inAccount(): AccountRegistrar {
    return this;
  }

  async createStarterProfile(): Promise<ProfileOutcome> {
    return { sid: 'sim_starter_profile' };
  }

  async createSoleProprietorBundle(): Promise<ProfileOutcome> {
    return { sid: 'sim_sole_proprietor_bundle' };
  }

  async createBusinessProfile(): Promise<ProfileOutcome> {
    return { sid: 'sim_business_profile' };
  }

  async createBusinessBundle(): Promise<ProfileOutcome> {
    return { sid: 'sim_business_bundle' };
  }

  async createMessagingService(friendlyName: string): Promise<string> {
    console.info('[a2p:simulated] messaging service', { friendlyName });
    return `sim_service_${slug(friendlyName)}`;
  }

  async createBrand(input: { kind: RegistrationKind }): Promise<BrandReview & { brandId: string }> {
    console.info('[a2p:simulated] brand', { kind: input.kind, answeringWith: this.status });
    // The cell is taken as confirmed: there is no phone to text in a simulation.
    return { brandId: `sim_brand_${input.kind}`, ...this.review(), phoneConfirmed: true };
  }

  async brandReview(): Promise<BrandReview> {
    return { ...this.review(), phoneConfirmed: true };
  }

  async correctProfiles(): Promise<ProfileOutcome> {
    return { sid: 'sim_corrected_profiles' };
  }

  async resubmitBrand(): Promise<null> {
    console.info('[a2p:simulated] brand sent for review again');
    return null;
  }

  async deleteCampaign(): Promise<void> {
    console.info('[a2p:simulated] refused campaign removed');
  }

  async resendPhoneCode(): Promise<void> {
    console.info('[a2p:simulated] confirmation text sent again');
  }

  async createCampaign(): Promise<Review & { campaignId: string }> {
    return { campaignId: 'sim_campaign', ...this.review() };
  }

  async campaignReview(): Promise<Review> {
    // No tier: Twilio does not report one for these registrations either, so
    // the tier comes from the business's own details, the same as for real.
    return this.review();
  }

  async buyNumber(): Promise<{ sid: string; phoneNumber: string }> {
    return { sid: 'sim_number', phoneNumber: '+15005550006' };
  }

  async attachNumber(): Promise<void> {}
}

const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '_').toLowerCase() || 'unknown';
