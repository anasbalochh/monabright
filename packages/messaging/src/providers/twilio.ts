import { beforeSending, NotSentError, type NotSentReason } from '../not-sent.js';
import { toE164 } from '../phone.js';
import type { MessageProvider, OutboundMessage } from '@monabright/shared';
import type {
  AccountRegistrar,
  BrandReview,
  CampaignSubmission,
  ProfileOutcome,
  ProfileSids,
  RegisteredBusiness,
  Registrar,
  RegistrationKind,
  Review,
  SoleProprietor,
} from '../registration.js';

/**
 * Twilio.
 *
 * Talks to the REST API with fetch rather than the SDK. Our surface is a
 * handful of calls, the SDK is a large dependency, and the eslint rule that
 * bans importing `twilio` outside this package stays meaningful either way.
 *
 * ## Accounts
 *
 * Constructed with our main account's credentials. Each agent is registered in
 * a sub-account of it (Twilio's "ISV architecture #1"), and everything about
 * their registration (profiles, brand, campaign, Messaging Service, number) is
 * created inside that sub-account. Twilio's rule for which credentials work
 * where: the main account's open every v2010 resource of a sub-account
 * (api.twilio.com/2010-04-01/Accounts/AC...), but resources on the other
 * subdomains (messaging., trusthub.) answer only to the sub-account's own.
 * So the sub-account's auth token is read from Twilio with the main
 * credentials when it is first needed, held in memory for this process, and
 * never stored or logged.
 *
 * ## What is proven and what is not
 *
 * Every request shape below is covered by tests that stub fetch: the URL, the
 * credentials, the encoding, and what happens to each kind of error. The shapes
 * follow Twilio's own API walkthroughs for ISVs (Sole Proprietor, and Standard
 * and Low-Volume Standard). What none of that proves is the half that needs an
 * account: the registration flow has not yet been run against Twilio with
 * real credentials, and should be watched closely the first time it is.
 */

const API = 'https://api.twilio.com';
const MESSAGING = 'https://messaging.twilio.com';
const TRUSTHUB = 'https://trusthub.twilio.com';

/** Twilio's fixed Trust Hub policies, from its two ISV walkthroughs. */
const STARTER_PROFILE_POLICY = 'RN806dd6cd175f314e1f96a9727ee271f4';
const SOLE_PROPRIETOR_POLICY = 'RN670d5d2e282a6130ae063b234b6019c8';
const SECONDARY_PROFILE_POLICY = 'RNdfbf3fae0e1107f8aded0e7cead80bf5';
const A2P_PROFILE_POLICY = 'RNb0d4771c2c98518d916a3d4cd70a8f8b';

/** Our entity types, in the words Twilio's business profile accepts. */
const BUSINESS_TYPE: Record<string, string> = {
  sole_proprietor: 'Sole Proprietorship',
  llc: 'Limited Liability Corporation',
  corporation: 'Corporation',
  partnership: 'Partnership',
};

export interface TwilioConfig {
  /** Our main account. */
  accountSid: string;
  authToken: string;
  /**
   * Our own approved Primary Customer Profile (BU...), the ISV Reseller one.
   * Twilio has every profile made for an agent point back to it.
   */
  primaryProfileSid?: string;
  /**
   * Where this org's campaign and numbers live.
   *
   * Per client, never one for the deployment: a campaign a carrier approved
   * describes one business's messaging programme, and one sender is what shows
   * up on the recipient's phone.
   */
  resolveOrg(orgId: string): Promise<OrgTwilioIds | null>;
  /** Where Twilio reports delivered / undelivered / failed for each text. */
  statusCallbackUrl?: string;
  /** Where texts to an agent's number arrive, set on each Messaging Service. */
  inboundUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface OrgTwilioIds {
  /** The sub-account the registration lives in. Absent means our main account. */
  accountSid?: string | null;
  messagingServiceSid?: string | null;
  brandSid?: string | null;
  campaignSid?: string | null;
  customerProfileSid?: string | null;
}

/** Twilio's codes for a number that will never take this text. */
const BAD_NUMBER = new Set([
  21211, // not a valid number
  21265, // a short code
  21408, // a country we do not send to
  21612, // no route to it from our number
  21614, // not a mobile number
]);
/** They replied STOP to this number. */
const OPTED_OUT = 21610;

/**
 * A Twilio error, with the parts that identify it kept.
 *
 * Twilio's error codes are documented and specific (21610 is "recipient has
 * opted out", 63024 is "invalid message body") so the code is worth far more
 * than the HTTP status. Losing it and reporting "request failed" is the
 * difference between a fixable problem and an afternoon.
 */
/** How long to wait for one answer. Twilio's own are well under a few seconds. */
const TIMEOUT_MS = 20_000;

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

  /**
   * For a text: why it did not go, or null when it may have. Only a 4xx is
   * Twilio saying no. A 5xx, or a page that is not Twilio's, says nothing
   * about whether the text was taken.
   */
  get notSent(): NotSentReason | null {
    if (this.status < 400 || this.status >= 500) return null;
    if (this.code === OPTED_OUT) return 'opted_out';
    return this.code !== null && BAD_NUMBER.has(this.code) ? 'bad_address' : 'send_failed';
  }
}

interface Credentials {
  sid: string;
  token: string;
}

type Http = <T>(step: string, url: string, body?: URLSearchParams | 'DELETE') => Promise<T>;

export class TwilioProvider implements MessageProvider, Registrar {
  readonly name = 'twilio';
  private readonly fetchImpl: typeof fetch;
  /** Sub-account auth tokens, by account SID. In memory only. */
  private readonly tokens = new Map<string, string>();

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
    const ids = await beforeSending(this.config.resolveOrg(msg.orgId));
    if (!ids?.messagingServiceSid) {
      throw new NotSentError(
        'send_failed',
        'This business has no Messaging Service. That comes from an approved A2P ' +
          'registration — nothing can send before one exists.',
      );
    }

    // Twilio takes only E.164; contacts keep the number as it was typed.
    const to = toE164(msg.to);
    if (!to) throw new NotSentError('bad_address', `"${msg.to}" is not a phone number a text can be sent to.`);

    const body = new URLSearchParams({
      To: to,
      Body: msg.body,
      // The Messaging Service rather than a bare From number: it carries the
      // campaign, and it is what lets numbers be added or swapped later
      // without touching the registration.
      MessagingServiceSid: ids.messagingServiceSid,
    });
    if (this.config.statusCallbackUrl) body.set('StatusCallback', this.config.statusCallbackUrl);

    // Messages are a v2010 resource, so our main credentials can send from a
    // sub-account's service: the account in the path is the agent's own.
    const account = ids.accountSid || this.config.accountSid;
    const res = await this.call<{ sid: string }>(
      this.main(),
      'send',
      `${API}/2010-04-01/Accounts/${account}/Messages.json`,
      body,
    );
    return { providerId: res.sid, simulated: false };
  }

  async campaignStatus(orgId: string): Promise<'none' | 'pending' | 'approved' | 'rejected'> {
    const ids = await this.config.resolveOrg(orgId);
    if (!ids?.messagingServiceSid) return 'none';

    const http = await this.httpFor(ids.accountSid || this.config.accountSid);
    const res = await http<{ campaign_status?: string }>(
      'campaignStatus',
      `${MESSAGING}/v1/Services/${ids.messagingServiceSid}/Compliance/Usa2p`,
    );
    return mapCampaignStatus(res.campaign_status);
  }

  // -------------------------------------------------------------- accounts

  /**
   * The agent's sub-account: the one an earlier run made, found by its name,
   * or a new one. Twilio does not charge for sub-accounts; it allows 1,000 by
   * default and more on request.
   */
  async openAccount(friendlyName: string): Promise<string> {
    const query = new URLSearchParams({ FriendlyName: friendlyName });
    const found = await this.call<{ accounts?: { sid: string; status?: string }[] }>(
      this.main(),
      'findAccount',
      `${API}/2010-04-01/Accounts.json?${query}`,
    );
    // A closed account cannot be reopened. A suspended one is still theirs:
    // it was suspended on purpose, and making a new one would undo that.
    const existing = found.accounts?.find((a) => a.status !== 'closed');
    if (existing) return existing.sid;

    const made = await this.call<{ sid: string; auth_token?: string }>(
      this.main(),
      'createAccount',
      `${API}/2010-04-01/Accounts.json`,
      new URLSearchParams({ FriendlyName: friendlyName }),
    );
    if (made.auth_token) this.tokens.set(made.sid, made.auth_token);
    return made.sid;
  }

  /** Every registration step, inside one account. */
  inAccount(accountSid: string): AccountRegistrar {
    if (!accountSid) throw new Error('A Twilio account SID is needed to register a business.');
    const http: Http = (step, url, body) => this.httpFor(accountSid).then((h) => h(step, url, body));
    return new TwilioAccount(accountSid, http, this.config, () => this.profileEmail());
  }

  /**
   * An account's auth token, for checking a webhook's signature: our own from
   * configuration, a sub-account's read from Twilio. Null for an account that
   * is not one of ours, without asking Twilio anything.
   */
  async authTokenFor(accountSid: string, isOurs: (sid: string) => Promise<boolean>): Promise<string | null> {
    if (accountSid === this.config.accountSid) return this.config.authToken;
    if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) return null;
    if (this.tokens.has(accountSid)) return this.tokens.get(accountSid)!;
    if (!(await isOurs(accountSid))) return null;
    return this.subaccountToken(accountSid);
  }

  /**
   * Where Twilio writes about an EIN agent's profile: our address, not the
   * agent's, which is Twilio's rule for that kind. Read from our own Primary
   * profile, so there is no second place for it to be set wrong.
   */
  private async profileEmail(): Promise<string> {
    const ours = await this.call<{ email?: string }>(
      this.main(),
      'readPrimaryProfile',
      `${TRUSTHUB}/v1/CustomerProfiles/${this.config.primaryProfileSid}`,
    );
    if (!ours.email) throw new Error('Our Primary Customer Profile has no email address on it.');
    return ours.email;
  }

  // ----------------------------------------------------------------- http

  private main(): Credentials {
    return { sid: this.config.accountSid, token: this.config.authToken };
  }

  /** Requests made as the given account, with its own credentials. */
  private async httpFor(accountSid: string): Promise<Http> {
    const creds: Credentials =
      accountSid === this.config.accountSid
        ? this.main()
        : { sid: accountSid, token: await this.subaccountToken(accountSid) };
    return (step, url, body) => this.call(creds, step, url, body);
  }

  private async subaccountToken(accountSid: string): Promise<string> {
    const known = this.tokens.get(accountSid);
    if (known) return known;
    const account = await this.call<{ auth_token?: string; owner_account_sid?: string }>(
      this.main(),
      'readAccount',
      `${API}/2010-04-01/Accounts/${accountSid}.json`,
    );
    // Twilio answers only for our own sub-accounts with these credentials,
    // but the owner is checked as well: a token is not borrowed from anyone.
    if (!account.auth_token || (account.owner_account_sid && account.owner_account_sid !== this.config.accountSid)) {
      throw new Error(`Twilio account ${accountSid} is not a sub-account of ours.`);
    }
    this.tokens.set(accountSid, account.auth_token);
    return account.auth_token;
  }

  /** A GET, a POST when there is a body, or a DELETE. */
  private async call<T>(
    creds: Credentials,
    step: string,
    url: string,
    body?: URLSearchParams | 'DELETE',
  ): Promise<T> {
    const authorization = `Basic ${Buffer.from(`${creds.sid}:${creds.token}`, 'utf8').toString('base64')}`;
    // Without a limit, one request Twilio never answers holds the whole run
    // until the platform kills it, and every other agent waits with it.
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const res = await this.fetchImpl(
      url,
      body instanceof URLSearchParams
        ? {
            method: 'POST',
            signal,
            headers: { Authorization: authorization, 'content-type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
          }
        : { method: body ?? 'GET', signal, headers: { Authorization: authorization } },
    );
    return read<T>(step, res);
  }
}

/**
 * One account's registration: an agent's sub-account, as a rule.
 *
 * Each method is one step of `advanceRegistration`, and creates only what that
 * step needs. A step that stops half-way leaves Trust Hub drafts behind and is
 * run again in full: drafts cost nothing, and nothing paid for is created
 * until the brand.
 */
class TwilioAccount implements AccountRegistrar {
  constructor(
    private readonly sid: string,
    private readonly http: Http,
    private readonly config: TwilioConfig,
    private readonly profileEmail: () => Promise<string>,
  ) {}

  /**
   * The Starter Customer Profile: who the agent is. Twilio's steps 1.2 to 1.8:
   * the profile, the person, their address, all three tied together with our
   * own Primary profile, checked against Twilio's policy, then submitted.
   */
  async createStarterProfile(b: SoleProprietor): Promise<ProfileOutcome> {
    const primary = this.primaryProfile();
    return userData(async () => {
      const profile = await this.http<{ sid: string }>(
        'createStarterProfile',
        `${TRUSTHUB}/v1/CustomerProfiles`,
        new URLSearchParams({
          FriendlyName: `${b.brandName} Starter Profile`.slice(0, 64),
          Email: b.email,
          PolicySid: STARTER_PROFILE_POLICY,
        }),
      );
      const person = await this.http<{ sid: string }>(
        'createStarterEndUser',
        `${TRUSTHUB}/v1/EndUsers`,
        new URLSearchParams({
          FriendlyName: `${b.firstName} ${b.lastName}`.slice(0, 64),
          Type: 'starter_customer_profile_information',
          Attributes: soleAttributes(b).starter_customer_profile_information!,
        }),
      );
      const document = await this.addressDocument(`${b.firstName} ${b.lastName}`, b.brandName, b);
      await this.assign('CustomerProfiles', profile.sid, [person.sid, document, primary]);
      return this.evaluateAndSubmit('CustomerProfiles', profile.sid, STARTER_PROFILE_POLICY);
    });
  }

  /**
   * The Sole Proprietor A2P Trust Bundle: the brand name and the cell Twilio
   * will text. Twilio's steps 2.2 to 2.6.
   */
  async createSoleProprietorBundle(b: SoleProprietor, starterProfileSid: string): Promise<ProfileOutcome> {
    return userData(async () => {
      const bundle = await this.http<{ sid: string }>(
        'createSoleProprietorBundle',
        `${TRUSTHUB}/v1/TrustProducts`,
        new URLSearchParams({
          FriendlyName: `${b.brandName} Sole Proprietor A2P`.slice(0, 64),
          Email: b.email,
          PolicySid: SOLE_PROPRIETOR_POLICY,
        }),
      );
      const info = await this.http<{ sid: string }>(
        'createSoleProprietorEndUser',
        `${TRUSTHUB}/v1/EndUsers`,
        new URLSearchParams({
          FriendlyName: `${b.brandName} sole proprietor`.slice(0, 64),
          Type: 'sole_proprietor_information',
          Attributes: soleAttributes(b).sole_proprietor_information!,
        }),
      );
      await this.assign('TrustProducts', bundle.sid, [info.sid, starterProfileSid]);
      return this.evaluateAndSubmit('TrustProducts', bundle.sid, SOLE_PROPRIETOR_POLICY);
    });
  }

  /**
   * The Secondary Customer Profile: a business with an EIN, and the person who
   * speaks for it. Twilio's steps 1.1 to 1.11 for Low-Volume Standard.
   */
  async createBusinessProfile(b: RegisteredBusiness): Promise<ProfileOutcome> {
    const primary = this.primaryProfile();
    const email = await this.profileEmail();
    return userData(async () => {
      const profile = await this.http<{ sid: string }>(
        'createBusinessProfile',
        `${TRUSTHUB}/v1/CustomerProfiles`,
        new URLSearchParams({
          FriendlyName: `${b.legalName} Customer Profile`.slice(0, 64),
          Email: email,
          PolicySid: SECONDARY_PROFILE_POLICY,
        }),
      );
      const business = await this.http<{ sid: string }>(
        'createBusinessEndUser',
        `${TRUSTHUB}/v1/EndUsers`,
        new URLSearchParams({
          FriendlyName: `${b.legalName} business`.slice(0, 64),
          Type: 'customer_profile_business_information',
          Attributes: businessAttributes(b).customer_profile_business_information!,
        }),
      );
      const person = await this.http<{ sid: string }>(
        'createRepresentative',
        `${TRUSTHUB}/v1/EndUsers`,
        new URLSearchParams({
          FriendlyName: `${b.firstName} ${b.lastName}`.slice(0, 64),
          Type: 'authorized_representative_1',
          Attributes: businessAttributes(b).authorized_representative_1!,
        }),
      );
      const document = await this.addressDocument(b.legalName, b.legalName, b);
      await this.assign('CustomerProfiles', profile.sid, [business.sid, person.sid, document, primary]);
      return this.evaluateAndSubmit('CustomerProfiles', profile.sid, SECONDARY_PROFILE_POLICY);
    });
  }

  /**
   * The A2P Trust Product that goes with it. Twilio's steps 2.1 to 2.6. Every
   * agent's business is private; the stock fields are for listed companies.
   */
  async createBusinessBundle(b: RegisteredBusiness, customerProfileSid: string): Promise<ProfileOutcome> {
    const email = await this.profileEmail();
    return userData(async () => {
      const bundle = await this.http<{ sid: string }>(
        'createBusinessBundle',
        `${TRUSTHUB}/v1/TrustProducts`,
        new URLSearchParams({
          FriendlyName: `${b.legalName} A2P`.slice(0, 64),
          Email: email,
          PolicySid: A2P_PROFILE_POLICY,
        }),
      );
      const info = await this.http<{ sid: string }>(
        'createMessagingEndUser',
        `${TRUSTHUB}/v1/EndUsers`,
        new URLSearchParams({
          FriendlyName: `${b.legalName} messaging`.slice(0, 64),
          Type: 'us_a2p_messaging_profile_information',
          Attributes: JSON.stringify({ company_type: 'private' }),
        }),
      );
      await this.assign('TrustProducts', bundle.sid, [info.sid, customerProfileSid]);
      return this.evaluateAndSubmit('TrustProducts', bundle.sid, A2P_PROFILE_POLICY);
    });
  }

  /** Our own profile, which every agent's is tied to. Missing is ours to fix, so it throws. */
  private primaryProfile(): string {
    if (!this.config.primaryProfileSid) {
      throw new Error('TWILIO_PRIMARY_PROFILE_SID is not set, so an agent’s profile cannot be made.');
    }
    return this.config.primaryProfileSid;
  }

  /** The business address, as the document a profile takes it in. */
  private async addressDocument(
    customerName: string,
    businessName: string,
    b: Pick<SoleProprietor, 'street' | 'street2' | 'city' | 'state' | 'postalCode'>,
  ): Promise<string> {
    const address = addressFields(customerName, b);
    address.set('IsoCountry', 'US');
    const made = await this.http<{ sid: string }>(
      'createAddress',
      `${API}/2010-04-01/Accounts/${this.sid}/Addresses.json`,
      address,
    );
    const document = await this.http<{ sid: string }>(
      'createAddressDocument',
      `${TRUSTHUB}/v1/SupportingDocuments`,
      new URLSearchParams({
        FriendlyName: `${businessName} address`.slice(0, 64),
        Type: 'customer_profile_address',
        Attributes: JSON.stringify({ address_sids: made.sid }),
      }),
    );
    return document.sid;
  }

  /** Ties the parts of a bundle to it, one request each, as Twilio has it. */
  private async assign(kind: 'CustomerProfiles' | 'TrustProducts', sid: string, objects: string[]): Promise<void> {
    for (const objectSid of objects) {
      await this.http(
        'assign',
        `${TRUSTHUB}/v1/${kind}/${sid}/EntityAssignments`,
        new URLSearchParams({ ObjectSid: objectSid }),
      );
    }
  }

  /**
   * The agent's own Messaging Service: the box their campaign and their
   * number live in. Inbound texts and delivery reports come back to us, and
   * the webhook works out whose they are from the service.
   */
  async createMessagingService(friendlyName: string): Promise<string> {
    const body = new URLSearchParams({ FriendlyName: friendlyName.slice(0, 64) });
    if (this.config.inboundUrl) body.set('InboundRequestUrl', this.config.inboundUrl);
    if (this.config.statusCallbackUrl) body.set('StatusCallback', this.config.statusCallbackUrl);
    const res = await this.http<{ sid: string }>('createMessagingService', `${MESSAGING}/v1/Services`, body);
    return res.sid;
  }

  /**
   * What is there already, asked before anything paid for is made.
   *
   * An answer can be lost after Twilio has taken the order: the line drops, or
   * our own save fails. The next run would order it again, and pay again.
   */
  private async listed<T>(step: string, url: string, key?: string): Promise<T[]> {
    const res = await this.http<Record<string, unknown> & { meta?: { key?: string } }>(step, url);
    // Twilio's newer lists name their own array; the 2010 API does not.
    const rows = res?.[key ?? res.meta?.key ?? ''];
    return Array.isArray(rows) ? (rows as T[]) : [];
  }

  /**
   * The brand: the business, reviewed once. Paid for.
   *
   * Twilio asks for two different Trust Hub bundles, the Customer Profile and
   * the A2P profile; one SID sent as both is a rejection. A Low-Volume
   * Standard brand skips secondary vetting, which is for high-volume senders
   * and costs extra.
   */
  async createBrand(input: {
    customerProfileSid: string;
    a2pProfileSid: string;
    kind: RegistrationKind;
  }): Promise<BrandReview & { brandId: string }> {
    if (!input.customerProfileSid || !input.a2pProfileSid) {
      // Refused rather than attempted. A brand built without a verified
      // business is rejected, and a rejection costs the client a review cycle.
      throw new Error(
        'This business has no verified Customer Profile and A2P profile, so a brand cannot be created.',
      );
    }
    const made = (await this.listed<BrandResponse>('findBrand', `${MESSAGING}/v1/a2p/BrandRegistrations?PageSize=50`)).find(
      (b) =>
        b.customer_profile_bundle_sid === input.customerProfileSid &&
        b.a2p_profile_bundle_sid === input.a2pProfileSid &&
        !String(b.status).startsWith('DELETION'),
    );
    if (made) return { brandId: made.sid, ...brandReview(made) };

    const body = new URLSearchParams({
      CustomerProfileBundleSid: input.customerProfileSid,
      A2PProfileBundleSid: input.a2pProfileSid,
      BrandType: input.kind === 'sole_proprietor' ? 'SOLE_PROPRIETOR' : 'STANDARD',
    });
    if (input.kind === 'low_volume') body.set('SkipAutomaticSecVet', 'true');
    const res = await this.http<BrandResponse>('createBrand', `${MESSAGING}/v1/a2p/BrandRegistrations`, body);
    return { brandId: res.sid, ...brandReview(res) };
  }

  async brandReview(brandId: string): Promise<BrandReview> {
    const res = await this.http<BrandResponse>('brandReview', `${MESSAGING}/v1/a2p/BrandRegistrations/${brandId}`);
    return brandReview(res);
  }

  /**
   * A refused brand is corrected where it stands: the people, the business and
   * the address already in its two bundles are updated, and the bundles sent
   * in again. Making new ones instead would mean a new brand, paid for again.
   */
  async correctProfiles(
    business: { sole: SoleProprietor } | { registered: RegisteredBusiness },
    profiles: ProfileSids,
  ): Promise<ProfileOutcome> {
    const sole = 'sole' in business;
    const attributes: Partial<Record<string, string>> = sole
      ? soleAttributes(business.sole)
      : businessAttributes(business.registered);
    const address = sole
      ? addressFields(`${business.sole.firstName} ${business.sole.lastName}`, business.sole)
      : addressFields(business.registered.legalName, business.registered);

    return userData(async () => {
      for (const [kind, sid] of [
        ['CustomerProfiles', profiles.customerProfileSid],
        ['TrustProducts', profiles.a2pProfileSid],
      ] as const) {
        const parts = await this.http<{ results?: { object_sid: string }[] }>(
          'readAssignments',
          `${TRUSTHUB}/v1/${kind}/${sid}/EntityAssignments?PageSize=50`,
        );
        for (const { object_sid: part } of parts.results ?? []) {
          if (part.startsWith('IT')) await this.correctEndUser(part, attributes);
          else if (part.startsWith('RD')) await this.correctAddress(part, address);
        }
      }
      const first = await this.evaluateAndSubmit(
        'CustomerProfiles',
        profiles.customerProfileSid,
        sole ? STARTER_PROFILE_POLICY : SECONDARY_PROFILE_POLICY,
      );
      if ('problem' in first) return first;
      return this.evaluateAndSubmit(
        'TrustProducts',
        profiles.a2pProfileSid,
        sole ? SOLE_PROPRIETOR_POLICY : A2P_PROFILE_POLICY,
      );
    });
  }

  private async correctEndUser(sid: string, attributes: Partial<Record<string, string>>): Promise<void> {
    const url = `${TRUSTHUB}/v1/EndUsers/${sid}`;
    const { type } = await this.http<{ type?: string }>('readEndUser', url);
    const corrected = attributes[type ?? ''];
    if (corrected) await this.http('correctEndUser', url, new URLSearchParams({ Attributes: corrected }));
  }

  private async correctAddress(documentSid: string, address: URLSearchParams): Promise<void> {
    const document = await this.http<{ attributes?: { address_sids?: string | string[] } }>(
      'readAddressDocument',
      `${TRUSTHUB}/v1/SupportingDocuments/${documentSid}`,
    );
    for (const sid of [document.attributes?.address_sids ?? []].flat()) {
      await this.http('correctAddress', `${API}/2010-04-01/Accounts/${this.sid}/Addresses/${sid}.json`, address);
    }
  }

  /** Twilio takes this three times for one brand, and says so in a 400 after that. */
  async resubmitBrand(brandId: string): Promise<{ problem: string } | null> {
    const sent = await userData(async () => {
      await this.http('resubmitBrand', `${MESSAGING}/v1/a2p/BrandRegistrations/${brandId}`, new URLSearchParams());
      return { sid: brandId };
    });
    return 'problem' in sent ? sent : null;
  }

  async resendPhoneCode(brandId: string): Promise<void> {
    await this.http(
      'resendPhoneCode',
      `${MESSAGING}/v1/a2p/BrandRegistrations/${brandId}/SmsOtp`,
      new URLSearchParams(),
    );
  }

  /**
   * The campaign, on the agent's own service. Twilio refuses it before the
   * brand is APPROVED (and, for a Sole Proprietor, confirmed from their cell).
   * A Sole Proprietor brand has one use case, SOLE_PROPRIETOR; everyone else
   * is LOW_VOLUME, "Low Volume Mixed", which is what an agent sends.
   */
  async createCampaign(
    serviceSid: string,
    brandId: string,
    kind: RegistrationKind,
    campaign: CampaignSubmission,
  ): Promise<Review & { campaignId: string }> {
    const campaigns = `${MESSAGING}/v1/Services/${serviceSid}/Compliance/Usa2p`;
    // A refused one is not reused: it is taken off, and a new one is reviewed.
    const made = (
      await this.listed<{ sid: string; brand_registration_sid?: string; campaign_status?: string }>(
        'findCampaign',
        `${campaigns}?PageSize=20`,
      )
    ).find((c) => c.brand_registration_sid === brandId && c.campaign_status !== 'FAILED');
    if (made) return { campaignId: made.sid, ...campaignReview(made.campaign_status) };

    const body = new URLSearchParams({
      BrandRegistrationSid: brandId,
      Description: String(campaign.description ?? ''),
      MessageFlow: String(campaign.optInDescription ?? ''),
      UsAppToPersonUsecase: kind === 'sole_proprietor' ? 'SOLE_PROPRIETOR' : 'LOW_VOLUME',
      // Both true of what this product sends: a booking or policy link goes in
      // the messages, and the agent's own number is in the sign-off. Declaring
      // them wrongly is a rejection on review.
      HasEmbeddedLinks: 'true',
      HasEmbeddedPhone: 'true',
    });
    if (campaign.privacyUrl) body.set('PrivacyPolicyUrl', String(campaign.privacyUrl));
    if (campaign.termsUrl) body.set('TermsAndConditionsUrl', String(campaign.termsUrl));
    appendSamples(body, campaign.sampleMessages);
    const res = await this.http<{ sid: string; campaign_status?: string }>(
      'createCampaign',
      campaigns,
      body,
    );
    return { campaignId: res.sid, ...campaignReview(res.campaign_status) };
  }

  async campaignReview(serviceSid: string, campaignId: string): Promise<Review> {
    const res = await this.http<{ campaign_status?: string; errors?: unknown }>(
      'campaignReview',
      `${MESSAGING}/v1/Services/${serviceSid}/Compliance/Usa2p/${campaignId}`,
    );
    return campaignReview(res.campaign_status, res.errors);
  }

  async deleteCampaign(serviceSid: string, campaignId: string): Promise<void> {
    try {
      await this.http(
        'deleteCampaign',
        `${MESSAGING}/v1/Services/${serviceSid}/Compliance/Usa2p/${campaignId}`,
        'DELETE',
      );
    } catch (e) {
      // Already gone: an earlier run removed it and stopped before saying so.
      if (!(e instanceof TwilioError && e.status === 404)) throw e;
    }
  }

  /**
   * A local number near the agent: their area code first, then their state.
   * Bought in their account and billed monthly, which is why the caller
   * records it before doing anything else with it.
   */
  async buyNumber(near: { areaCode: string | null; state: string | null }): Promise<{
    sid: string;
    phoneNumber: string;
  }> {
    // An agent's own sub-account holds their one number and nothing else. Our
    // own account holds ours, which are never handed to an agent.
    if (this.sid !== this.config.accountSid) {
      const [owned] = await this.listed<{ sid: string; phone_number: string }>(
        'findNumber',
        `${API}/2010-04-01/Accounts/${this.sid}/IncomingPhoneNumbers.json?PageSize=1`,
        'incoming_phone_numbers',
      );
      if (owned) return { sid: owned.sid, phoneNumber: owned.phone_number };
    }

    const searches: Record<string, string>[] = [];
    if (near.areaCode) searches.push({ AreaCode: near.areaCode });
    if (near.state) searches.push({ InRegion: near.state });
    searches.push({});

    for (const filter of searches) {
      const query = new URLSearchParams({ SmsEnabled: 'true', PageSize: '1', ...filter });
      const found = await this.http<{ available_phone_numbers?: { phone_number: string }[] }>(
        'searchNumbers',
        `${API}/2010-04-01/Accounts/${this.sid}/AvailablePhoneNumbers/US/Local.json?${query}`,
      );
      const pick = found.available_phone_numbers?.[0]?.phone_number;
      if (!pick) continue;
      const bought = await this.http<{ sid: string; phone_number: string }>(
        'buyNumber',
        `${API}/2010-04-01/Accounts/${this.sid}/IncomingPhoneNumbers.json`,
        new URLSearchParams({ PhoneNumber: pick }),
      );
      return { sid: bought.sid, phoneNumber: bought.phone_number };
    }
    throw new Error('No US local number with SMS was available to buy.');
  }

  async attachNumber(serviceSid: string, numberSid: string): Promise<void> {
    const numbers = `${MESSAGING}/v1/Services/${serviceSid}/PhoneNumbers`;
    try {
      await this.http('attachNumber', numbers, new URLSearchParams({ PhoneNumberSid: numberSid }));
    } catch (e) {
      // On there already, from a run that stopped before saying so. Refused
      // every hour from then on, an agent with everything approved never got
      // to send.
      const there = await this.http<{ sid?: string }>('findOnService', `${numbers}/${numberSid}`).catch(() => null);
      if (there?.sid !== numberSid) throw e;
    }
  }

  /**
   * Twilio's own check of a Trust Hub bundle, then its submission. A bundle
   * the policy calls noncompliant is not submitted: its reasons go back to the
   * agent instead, in Twilio's words.
   */
  private async evaluateAndSubmit(
    kind: 'CustomerProfiles' | 'TrustProducts',
    sid: string,
    policySid: string,
  ): Promise<ProfileOutcome> {
    const evaluation = await this.http<{ status?: string; results?: EvaluationResult[] }>(
      'evaluate',
      `${TRUSTHUB}/v1/${kind}/${sid}/Evaluations`,
      new URLSearchParams({ PolicySid: policySid }),
    );
    if (evaluation.status !== 'compliant') {
      return { problem: evaluationProblems(evaluation.results) };
    }
    await this.http('submit', `${TRUSTHUB}/v1/${kind}/${sid}`, new URLSearchParams({ Status: 'pending-review' }));
    return { sid };
  }
}

interface BrandResponse {
  sid: string;
  customer_profile_bundle_sid?: string;
  a2p_profile_bundle_sid?: string;
  status?: string;
  identity_status?: string;
  failure_reason?: string;
  errors?: unknown;
}

/** The sole proprietor's two records in Trust Hub, by Twilio's name for each. */
const soleAttributes = (b: SoleProprietor): Partial<Record<string, string>> => ({
  starter_customer_profile_information: JSON.stringify({
    first_name: b.firstName,
    last_name: b.lastName,
    email: b.email,
    phone_number: b.phone,
  }),
  sole_proprietor_information: JSON.stringify({
    brand_name: b.brandName,
    vertical: 'INSURANCE',
    mobile_phone_number: b.mobile,
  }),
});

/** The same for a business with an EIN: the business, and who speaks for it. */
const businessAttributes = (b: RegisteredBusiness): Partial<Record<string, string>> => ({
  customer_profile_business_information: JSON.stringify({
    business_name: b.legalName,
    website_url: b.website,
    business_regions_of_operation: 'USA_AND_CANADA',
    business_type: BUSINESS_TYPE[b.entityType] ?? b.entityType,
    business_registration_identifier: 'EIN',
    business_registration_number: b.ein,
    business_identity: 'direct_customer',
    business_industry: 'INSURANCE',
  }),
  authorized_representative_1: JSON.stringify({
    first_name: b.firstName,
    last_name: b.lastName,
    email: b.email,
    phone_number: b.phone,
    business_title: b.businessTitle,
    job_position: b.jobPosition,
  }),
});

const addressFields = (
  customerName: string,
  b: Pick<SoleProprietor, 'street' | 'street2' | 'city' | 'state' | 'postalCode'>,
): URLSearchParams =>
  new URLSearchParams({
    CustomerName: customerName,
    Street: b.street,
    City: b.city,
    Region: b.state,
    PostalCode: b.postalCode,
    ...(b.street2 ? { StreetSecondary: b.street2 } : {}),
  });

/** Why something was refused, in Twilio's words, each reason once. */
function refusal(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const reasons = (errors as { description?: string; error_code?: number }[])
    .filter((e) => e?.description || e?.error_code)
    .map((e) => [e.description, e.error_code ? `(Twilio ${e.error_code})` : ''].filter(Boolean).join(' '));
  return [...new Set(reasons)].join(' ').slice(0, 600) || undefined;
}

interface EvaluationResult {
  passed?: boolean;
  failure_reason?: string;
  invalid?: { failure_reason?: string }[];
}

/** What an evaluation found wrong, in Twilio's words, short enough to show. */
function evaluationProblems(results: EvaluationResult[] | undefined): string {
  const reasons = new Set<string>();
  for (const r of results ?? []) {
    if (r.passed) continue;
    const specific = (r.invalid ?? []).map((i) => i.failure_reason).filter(Boolean) as string[];
    for (const reason of specific.length ? specific : [r.failure_reason ?? '']) {
      if (reason) reasons.add(reason);
    }
  }
  return reasons.size ? [...reasons].join(' ').slice(0, 600) : 'Twilio did not accept the details and gave no reason.';
}

/**
 * A step built from the agent's own details. Twilio answering 400 means it
 * did not accept a detail (an address it cannot find, say); that is shown to
 * the agent as a hold. Anything else (our credentials, an outage) is ours,
 * and is thrown.
 */
async function userData(step: () => Promise<ProfileOutcome>): Promise<ProfileOutcome> {
  try {
    return await step();
  } catch (e) {
    if (e instanceof TwilioError && e.status === 400) return { problem: e.message.replace(/^[^:]+: /, '') };
    throw e;
  }
}

/**
 * Turns a response into a value or a named error.
 *
 * The step name travels with it because the registration flow is several
 * calls: "request failed" leaves whoever is reading the log to work out which
 * one, and the answer changes what they do about it.
 */
async function read<T>(step: string, res: Response): Promise<T> {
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
    throw new TwilioError(step, res.status, e?.code ?? null, e?.message ?? `HTTP ${res.status}`, e?.more_info);
  }
  return parsed as T;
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

/**
 * A brand's review, in our words.
 *
 * Anything not plainly APPROVED or FAILED is still in review, including
 * IN_REVIEW and states we have never seen. A status nobody recognised is not
 * permission to go on. `phoneConfirmed` is a Sole Proprietor's reply YES:
 * Twilio's identity_status VERIFIED (VETTED_VERIFIED is the vetted form of it).
 */
function brandReview(res: Omit<BrandResponse, 'sid'>): BrandReview {
  const identity = (res.identity_status ?? '').toUpperCase();
  const phoneConfirmed = identity === 'VERIFIED' || identity === 'VETTED_VERIFIED';
  switch ((res.status ?? '').toUpperCase()) {
    case 'APPROVED':
      return { status: 'approved', phoneConfirmed };
    case 'FAILED':
    case 'SUSPENDED': {
      const reason = refusal(res.errors) ?? res.failure_reason;
      return { status: 'rejected', ...(reason ? { reason } : {}) };
    }
    default:
      return { status: 'pending', phoneConfirmed };
  }
}

/** A campaign's review. VERIFIED is Twilio's word for approved. */
function campaignReview(status?: string, errors?: unknown): Review {
  switch ((status ?? '').toUpperCase()) {
    case 'VERIFIED':
      return { status: 'approved' };
    case 'FAILED': {
      const reason = refusal(errors);
      return { status: 'rejected', ...(reason ? { reason } : {}) };
    }
    default:
      return { status: 'pending' };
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
