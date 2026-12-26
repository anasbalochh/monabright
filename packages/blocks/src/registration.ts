import {
  campaignSamples,
  compliantConsent,
  gapsText,
  messageFlow,
  registrationGaps,
  registrationKind,
  type A2PUseCase,
  type OrgScopedDb,
} from '@monabright/shared';

/**
 * Preparing a carrier registration from what an account already has.
 *
 * Two things ask for one: the build, when the agent wanted texts, and the
 * agent themselves, on the Texting page. Both get the same submission, made
 * here from the org's legal details, its published consent form and the texts
 * its follow-ups really send. Nothing here talks to a carrier.
 */

/** The registration-relevant columns on orgs, written from the Diagnosis. */
interface OrgRegistrationRow {
  legal_name: string | null;
  entity_type: string | null;
  ein: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  website: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
}

interface Attempt {
  id: string;
  status: string;
  created_at?: string;
  ready_at?: string | null;
  brand_id?: string | null;
  campaign_id?: string | null;
  a2p_profile_sid?: string | null;
  customer_profile_sid?: string | null;
  subaccount_sid?: string | null;
  messaging_service_sid?: string | null;
  mobile_phone?: string | null;
  phone_code_sent_at?: string | null;
  phone_confirmed_at?: string | null;
  correcting?: string | null;
  payload?: { brand?: Record<string, string | null | undefined>; program?: TextingProgram } | null;
}

/** What this messaging programme is, and how someone comes to be on the list. A reviewer reads both. */
export interface TextingProgram {
  useCase: A2PUseCase;
  description: string;
  optInDescription: string;
}

/** The programme every agent on this product runs, for one asked for outside a build. */
const usualProgram = (business: string): TextingProgram => ({
  useCase: 'mixed',
  description:
    // The name is a person's when they register without a company.
    `${business} runs a life insurance business. These texts go to people who asked about life insurance or ` +
    'booked a call: replies to their enquiry, follow-ups, and reminders of their appointments.',
  optInDescription:
    'People ask to be contacted on the business’s own online form, and choose there whether to be texted. ' +
    'Someone who agrees in person is added by the agent, who records that they agreed.',
});

/**
 * Makes the submission, or brings the one being prepared up to date.
 *
 * Returns the id of a row it created, and null when it updated one or left
 * things alone: once the agent has sent it for approval, or it has gone to the
 * carriers, a later build does not change it underneath them.
 *
 * Whatever is missing is written on the row as `blocked_on` rather than
 * thrown. It used to throw, and the executor rolled back everything with it:
 * an owner with no website got no pipeline, no form and no follow-up. Seen in
 * production. Texts cannot go out until a registration clears whatever happens
 * (the send gate checks), so refusing the CRM protected nothing.
 */
export async function prepareRegistration(
  db: OrgScopedDb,
  orgId: string,
  program?: TextingProgram,
): Promise<string | null> {
  const [org, attempts, sequences, steps, consent, forms] = await Promise.all([
    db.selectOne<OrgRegistrationRow>('orgs', { id: orgId }),
    db.selectMany<Attempt>('a2p_registrations', {}),
    db.selectMany<{ id: string; active?: boolean }>('sequences', {}),
    db.selectMany<{ sequence_id: string; body: string; position: number; channel?: string }>('sequence_steps', {
      audience: 'contact',
    }),
    db.selectOne<{ consent_text: string; transactional_text?: string | null }>('forms', { slug: 'consent' }),
    db.selectMany<{ slug: string; public_key: string | null }>('forms', {}),
  ]);

  const live = attempts.find((a) => a.status !== 'rejected');
  if (live && ((live.status !== 'draft' && live.status !== 'blocked') || live.ready_at)) return null;
  // Already with Twilio, in part: what is on file is what Twilio has.
  if (live && !live.correcting && (live.a2p_profile_sid || live.brand_id)) return null;
  const refused = live
    ? undefined
    : [...attempts].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))[0];

  /**
   * Real messages from the follow-ups that are running, in the order they go
   * out. Only the texts: a reviewer compares the samples with the traffic, and
   * the body of an email never appears in it.
   */
  const retired = new Set(sequences.filter((s) => s.active === false).map((s) => s.id));
  const sampleMessages = campaignSamples(
    steps
      .filter((s) => s.channel !== 'email' && !retired.has(s.sequence_id))
      .sort((a, b) => a.position - b.position)
      .map((s) => s.body),
  );

  /**
   * Where the policy pages live: the capture form's public key, not its slug.
   * The public pages are found by the key (/f/<key>); built from the slug,
   * both policy links were dead, and a carrier opens both.
   */
  const publicBase = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
  const key = forms.find((f) => f.slug !== 'consent' && f.public_key)?.public_key ?? '';
  const page = publicBase && key ? `${publicBase}/f/${key}` : '';
  const privacyUrl = page && `${page}/privacy`;
  const termsUrl = page && `${page}/terms`;

  // A campaign refused after its business was approved keeps that business,
  // word for word: the brand it belongs to is already registered under it.
  const settled = refused?.campaign_id || live?.correcting === 'campaign';
  const before = (live ?? refused)?.payload?.brand;
  const brand =
    settled && before
      ? before
      : {
          legalName: org?.legal_name ?? null,
          entityType: org?.entity_type ?? null,
          ein: org?.ein ?? null,
          addressLine1: org?.address_line1 ?? null,
          addressLine2: org?.address_line2 ?? null,
          city: org?.city ?? null,
          state: org?.state ?? null,
          postalCode: org?.postal_code ?? null,
          // The agent's own. With none on file the registration waits, and
          // they add it on the Texting page when they have one.
          website: org?.website || null,
          contactName: org?.contact_name ?? null,
          email: org?.contact_email ?? null,
          phone: org?.contact_phone ?? null,
          // Given on the Texting page rather than to Sage.
          businessTitle: before?.businessTitle ?? null,
          jobPosition: before?.jobPosition ?? null,
        };

  // The build's own words are kept when this is only looked at again. After a
  // refusal they are not: they may be what was refused.
  const own = program ?? live?.payload?.program;
  const about = own ?? usualProgram(brand.legalName || 'This business');
  // What the carriers are told about opting in: the description, then the
  // facts of the published form, written by code.
  const standard = compliantConsent(brand.legalName ?? '');
  const optInDescription = page
    ? messageFlow({
        description: about.optInDescription,
        formUrl: page,
        marketingText: consent?.consent_text ?? standard.marketingText,
        transactionalText: consent?.transactional_text ?? standard.transactionalText,
        privacyUrl,
        termsUrl,
      })
    : about.optInDescription;

  /**
   * Every reason this would be refused, found before it is sent. Carrier
   * review is days to weeks, so a submission that goes out missing a website
   * costs weeks for something that was knowable on day one.
   */
  const blockedOn = gapsText(
    registrationGaps({ ...brand, consentText: consent?.consent_text, privacyUrl, termsUrl, sampleMessages }),
  );

  const campaign = {
    useCase: about.useCase,
    description: about.description,
    optInDescription,
    sampleMessages,
    privacyUrl,
    termsUrl,
  };
  const fields = {
    status: blockedOn ? 'blocked' : 'draft',
    blocked_on: blockedOn,
    use_case: about.useCase,
    description: about.description,
    opt_in_description: optInDescription,
    sample_messages: sampleMessages,
    privacy_url: privacyUrl,
    terms_url: termsUrl,
    // Kept whole. Three weeks later, "what did they object to" is a question
    // only the exact submission can answer.
    payload: { brand, campaign, ...(own ? { program: own } : {}) },
  };

  if (live) {
    await db.update('a2p_registrations', live.id, fields);
    return null;
  }
  const row = await db.insert('a2p_registrations', { ...fields, ...carriedOver(refused, brand) });
  return row.id;
}

/** What a new attempt keeps from the one the carriers refused, so it is not made or paid for twice. */
function carriedOver(
  refused: Attempt | undefined,
  brand: Record<string, string | null | undefined>,
): Record<string, unknown> {
  if (!refused) return {};
  const account = {
    subaccount_sid: refused.subaccount_sid ?? null,
    messaging_service_sid: refused.messaging_service_sid ?? null,
    mobile_phone: refused.mobile_phone ?? null,
  };
  const was = refused.payload?.brand;
  const sameKind =
    registrationKind(brand.entityType, brand.ein) === registrationKind(was?.entityType, was?.ein);
  // Nothing got as far as a brand, or it was the wrong kind: from the start.
  if (!refused.brand_id || !sameKind) return account;
  return {
    ...account,
    brand_id: refused.brand_id,
    customer_profile_sid: refused.customer_profile_sid ?? null,
    a2p_profile_sid: refused.a2p_profile_sid ?? null,
    phone_code_sent_at: refused.phone_code_sent_at ?? null,
    phone_confirmed_at: refused.phone_confirmed_at ?? null,
    campaign_id: refused.campaign_id ?? null,
    correcting: refused.campaign_id ? 'campaign' : 'brand',
  };
}
