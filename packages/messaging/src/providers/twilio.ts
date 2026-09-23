import { expectedTier } from '@monabright/shared';
import type {
  BrandTier,
  MessageProvider,
  OutboundMessage,
  RegistrationReceipt,
} from '@monabright/shared';

/**
 * Twilio.
 *
 * Talks to the REST API with fetch rather than the SDK. Our surface is four
 * calls, the SDK is a large dependency, and the eslint rule that bans
 * importing `twilio` outside this package stays meaningful either way.
 *
 * ## What is proven and what is not
 *
 * Every request shape below is covered by tests that stub fetch — the URL, the
 * auth header, the encoding, and what happens to each kind of error. What none
 * of that proves is the half that needs an account: no request here has ever
 * reached Twilio. The send path is a well-worn endpoint and is very likely
 * right; the A2P registration flow is intricate and should be treated as a
 * first draft until somebody runs it with real credentials.
 *
 * Saying that plainly is the point. Untested code that reads confidently is
 * how a client loses a carrier review cycle.
 *
 * ## What it does not do
 *
 * It does not create the TrustHub customer profile. That is business identity
 * verification — documents uploaded, an address confirmed, a person attested
 * to — and it is not a thing to drive blind against somebody's real business.
 * `submitRegistration` refuses clearly when there is no verified profile to
 * build a brand from, rather than submitting something that will be rejected.
 */

const API = 'https://api.twilio.com';
const MESSAGING = 'https://messaging.twilio.com';
const TRUSTHUB = 'https://trusthub.twilio.com';

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  /**
   * Where this org's campaign and numbers live.
   *
   * Per client, never one for the deployment — a campaign a carrier approved
   * describes one business's messaging programme, and one sender is what shows
   * up on the recipient's phone.
   */
  resolveOrg(orgId: string): Promise<OrgTwilioIds | null>;
  fetchImpl?: typeof fetch;
}

export interface OrgTwilioIds {
  messagingServiceSid?: string | null;
  brandSid?: string | null;
  campaignSid?: string | null;
  /** The verified TrustHub profile. Without it a brand cannot be created. */
  customerProfileSid?: string | null;
}

/**
 * A Twilio error, with the parts that identify it kept.
 *
 * Twilio's error codes are documented and specific — 21610 is "recipient has
 * opted out", 63024 is "invalid message body" — so the code is worth far more
 * than the HTTP status. Losing it and reporting "request failed" is the
 * difference between a fixable problem and an afternoon.
 */
export class TwilioError extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
    readonly code: number | null,
    message: string,
    readonly moreInfo?: string,
  ) {
    super(`${step}: ${message}${code ? ` (Twilio ${code})` : ''}`);
    this.name = 'TwilioError';
  }
}

export class TwilioProvider implements MessageProvider {
  readonly name = 'twilio';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: TwilioConfig) {
    if (!config.accountSid || !config.authToken) {
      // Fails at construction rather than on the first send. A provider that
      // looks configured and refuses every message at 3am is worse than one
      // that refuses to exist.
      throw new Error('TwilioProvider needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.');
    }
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  // ------------------------------------------------------------------ send

  async send(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }> {
    const ids = await this.config.resolveOrg(msg.orgId);
    if (!ids?.messagingServiceSid) {
      throw new Error(
        'This business has no Messaging Service. That comes from an approved A2P ' +
          'registration — nothing can send before one exists.',
      );
    }

    const body = new URLSearchParams({
      To: msg.to,
      Body: msg.body,
      // The Messaging Service rather than a bare From number: it carries the
      // campaign, and it is what lets numbers be added or swapped later
      // without touching the registration.
      MessagingServiceSid: ids.messagingServiceSid,
    });

    const res = await this.post<{ sid: string }>(
      'send',
      `${API}/2010-04-01/Accounts/${this.config.accountSid}/Messages.json`,
      body,
    );
    return { providerId: res.sid, simulated: false };
  }

  // ---------------------------------------------------------- registration

  async campaignStatus(orgId: string): Promise<'none' | 'pending' | 'approved' | 'rejected'> {
    const ids = await this.config.resolveOrg(orgId);
    if (!ids?.messagingServiceSid) return 'none';

    const res = await this.get<{ campaign_status?: string }>(
      'campaignStatus',
      `${MESSAGING}/v1/Services/${ids.messagingServiceSid}/Compliance/Usa2p`,
    );
    return mapCampaignStatus(res.campaign_status);
  }

  /**
   * Creates the brand, then the campaign.
   *
   * Two calls rather than one because they are two things: a brand is the
   * legal entity and is reviewed once, a campaign is a messaging programme
   * under it. A business with an approved brand that changes what it sends
   * needs a new campaign, not a new brand.
   */
  async submitRegistration(submission: unknown): Promise<RegistrationReceipt> {
    const s = submission as {
      brand?: Record<string, unknown>;
      campaign?: Record<string, unknown>;
      orgId?: string;
      ids?: OrgTwilioIds;
    };
    const ids = s.ids ?? {};
    const brand = s.brand ?? {};
    const campaign = s.campaign ?? {};

    if (!ids.customerProfileSid) {
      // Refused rather than attempted. A brand built on an unverified profile
      // is rejected, and a rejection costs the client a review cycle.
      throw new Error(
        'This business has no verified Twilio customer profile, so a brand cannot be ' +
          'created. Business identity verification — documents, address, an authorised ' +
          'contact — is not automated here, deliberately: it is not something to drive ' +
          'blind against a real business. Create the profile in the Twilio console, store ' +
          'its SID on the registration, and run this again.',
      );
    }

    const isSoleProprietor = brand.entityType === 'sole_proprietor';

    const brandRes = await this.post<{ sid: string; status?: string; failure_reason?: string }>(
      'createBrand',
      `${MESSAGING}/v1/a2p/BrandRegistrations`,
      new URLSearchParams({
        CustomerProfileBundleSid: ids.customerProfileSid,
        A2PProfileBundleSid: ids.customerProfileSid,
        // Sole proprietor brands are a distinct product with their own limits.
        // Registering one as standard is a rejection; registering a standard
        // brand as sole proprietor caps it at ~3,000 segments a day forever.
        ...(isSoleProprietor ? { BrandType: 'SOLE_PROPRIETOR' } : {}),
      }),
    );

    if (!ids.messagingServiceSid) {
      throw new Error(
        `Brand ${brandRes.sid} was created, but there is no Messaging Service to attach a ` +
          'campaign to. Create one for this business, store its SID on the registration, and ' +
          'run this again — the brand is reusable and does not need creating twice.',
      );
    }

    const campaignBody = new URLSearchParams({
      BrandRegistrationSid: brandRes.sid,
      Description: String(campaign.description ?? ''),
      MessageFlow: String(campaign.optInDescription ?? ''),
      UsAppToPersonUsecase: mapUseCase(campaign.useCase),
      // Both true of what this product sends: a booking or policy link goes in
      // the messages, and the agent's own number is in the sign-off. Declaring
      // them wrongly is a rejection on review.
      HasEmbeddedLinks: 'true',
      HasEmbeddedPhone: 'true',
    });
    appendSamples(campaignBody, campaign.sampleMessages);

    const campaignRes = await this.post<{ sid: string; campaign_status?: string }>(
      'createCampaign',
      `${MESSAGING}/v1/Services/${ids.messagingServiceSid}/Compliance/Usa2p`,
      campaignBody,
    );

    const status = mapCampaignStatus(campaignRes.campaign_status);
    return {
      brandId: brandRes.sid,
      campaignId: campaignRes.sid,
      status: status === 'none' ? 'submitted' : status,
      ...(status === 'approved'
        ? { assignedTier: expectedTier(String(brand.entityType ?? ''), Boolean(brand.ein)) as BrandTier }
        : {}),
      ...(brandRes.failure_reason ? { reason: brandRes.failure_reason } : {}),
    };
  }

  async registrationStatus(brandId: string, campaignId: string): Promise<RegistrationReceipt> {
    const res = await this.get<{ status?: string; failure_reason?: string }>(
      'registrationStatus',
      `${MESSAGING}/v1/a2p/BrandRegistrations/${brandId}`,
    );
    const status = mapBrandStatus(res.status);
    return {
      brandId,
      campaignId,
      status,
      ...(res.failure_reason ? { reason: res.failure_reason } : {}),
    };
  }

  /** The TrustHub profile, for whoever is checking one exists. */
  async customerProfile(sid: string): Promise<{ status?: string }> {
    return this.get('customerProfile', `${TRUSTHUB}/v1/CustomerProfiles/${sid}`);
  }

  // ----------------------------------------------------------------- http

  private authHeader(): string {
    const raw = `${this.config.accountSid}:${this.config.authToken}`;
    return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
  }

  private async post<T>(step: string, url: string, body: URLSearchParams): Promise<T> {
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    return this.read<T>(step, res);
  }

  private async get<T>(step: string, url: string): Promise<T> {
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: this.authHeader() },
    });
    return this.read<T>(step, res);
  }

  /**
   * Turns a response into a value or a named error.
   *
   * The step name travels with it because the registration flow is several
   * calls: "request failed" leaves whoever is reading the log to work out
   * which one, and the answer changes what they do about it.
   */
  private async read<T>(step: string, res: Response): Promise<T> {
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Twilio answers JSON. Anything else is a proxy, an outage page, or a
      // wrong URL, and the body is the most useful thing to report.
      throw new TwilioError(step, res.status, null, `non-JSON response: ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      const e = parsed as { code?: number; message?: string; more_info?: string };
      throw new TwilioError(
        step,
        res.status,
        e?.code ?? null,
        e?.message ?? `HTTP ${res.status}`,
        e?.more_info,
      );
    }
    return parsed as T;
  }
}

/**
 * Twilio's campaign vocabulary, in ours.
 *
 * Unknown maps to 'pending' rather than 'approved' on purpose: a status we do
 * not recognise is not permission to send, and a new Twilio state that
 * silently read as approved would be the worst possible default.
 */
function mapCampaignStatus(status?: string): 'none' | 'pending' | 'approved' | 'rejected' {
  switch ((status ?? '').toUpperCase()) {
    case 'VERIFIED':
    case 'APPROVED':
      return 'approved';
    case 'FAILED':
    case 'REJECTED':
      return 'rejected';
    case '':
      return 'none';
    default:
      return 'pending';
  }
}

function mapBrandStatus(status?: string): 'submitted' | 'pending' | 'approved' | 'rejected' {
  switch ((status ?? '').toUpperCase()) {
    case 'APPROVED':
      return 'approved';
    case 'FAILED':
      return 'rejected';
    case 'PENDING':
    case 'IN_REVIEW':
      return 'pending';
    default:
      return 'submitted';
  }
}

/**
 * Sample messages, as Twilio wants them.
 *
 * `MessageSamples` is a repeated parameter — the same key several times, not
 * `MessageSamples0`, `MessageSamples1`. Getting that wrong sends one sample
 * and drops the rest, and a campaign reviewed on one sample is a campaign
 * reviewed on less than the programme.
 */
function appendSamples(body: URLSearchParams, samples: unknown): void {
  const list = Array.isArray(samples) ? samples.slice(0, 5) : [];
  for (const sample of list) body.append('MessageSamples', String(sample));
}

function mapUseCase(useCase: unknown): string {
  switch (String(useCase)) {
    case 'customer_care':
      return 'CUSTOMER_CARE';
    case 'marketing':
      return 'MARKETING';
    default:
      return 'MIXED';
  }
}
