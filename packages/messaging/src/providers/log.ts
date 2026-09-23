import { expectedTier } from '@monabright/shared';
import type { MessageProvider, OutboundMessage, RegistrationReceipt } from '@monabright/shared';

/**
 * The provider used until Twilio lands.
 *
 * This is not a mock. Every check in sendSms() runs for real against it —
 * consent, STOP, quiet hours, caps. Messages record as "simulated" and, until
 * a campaign is approved, correctly refuse with campaign_not_approved.
 *
 * Swapping in TwilioProvider changes this one file and nothing above it.
 */
export class LogProvider implements MessageProvider {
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

  async campaignStatus(): Promise<'none' | 'pending' | 'approved' | 'rejected'> {
    return this.status;
  }

  /**
   * A registrar that answers immediately.
   *
   * The point of implementing it here rather than letting dev set a status by
   * hand: the way you get a sendable org in development becomes the same
   * sequence of steps it is in production — build, submit, decision written
   * back, send. An env var that made sendSms skip its campaign check was a
   * different code path for dev than for real clients, and different code
   * paths are where surprises live.
   *
   * What it does not simulate is the wait. Carrier review is one to three
   * weeks, and that is the part nothing can stand in for.
   */
  async submitRegistration(submission: unknown): Promise<RegistrationReceipt> {
    const brand = (submission as { brand?: { entityType?: string; ein?: string } })?.brand;
    const entityType = brand?.entityType ?? '';
    const assignedTier = expectedTier(entityType, Boolean(brand?.ein));

    console.info('[a2p:simulated] registration submitted', {
      entityType,
      hasEin: Boolean(brand?.ein),
      answeringWith: this.status,
    });

    // The status this provider was constructed with, so a dev or a test can
    // exercise pending and rejected as easily as approved. Defaults to the
    // one that is true of a brand nobody has reviewed yet.
    const status = this.status === 'none' ? 'pending' : this.status;

    return {
      brandId: `sim_brand_${slug(entityType)}`,
      campaignId: 'sim_campaign',
      status,
      ...(status === 'approved' ? { assignedTier } : {}),
      ...(status === 'rejected'
        ? { reason: 'Simulated rejection. Set CAMPAIGN_STATUS to change this.' }
        : {}),
    };
  }

  async registrationStatus(brandId: string, campaignId: string): Promise<RegistrationReceipt> {
    const status = this.status === 'none' ? 'pending' : this.status;
    return {
      brandId,
      campaignId,
      status,
      ...(status === 'approved' ? { assignedTier: 'sole_proprietor' as const } : {}),
    };
  }
}

const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '_').toLowerCase() || 'unknown';
