import { z } from 'zod';
import { REQUIRED_SMS_CLAUSES } from './messaging.js';

/**
 * A2P 10DLC registration.
 *
 * Before a carrier will carry application-to-person texts in the US, the
 * business behind them has to be registered — a *brand*, which is the legal
 * entity, and a *campaign*, which is the messaging programme under it. Review
 * takes days to weeks and comes back approved or rejected with a reason.
 *
 * Nothing in this module talks to a registrar. It is the contract, the
 * completeness check, and the rules that decide whether a submission is worth
 * making — because a rejected registration costs the client one to three weeks
 * of the carriers' time, not ours, and the cheapest rejection is the one that
 * never gets sent.
 */

export const A2PUseCase = z.enum(['customer_care', 'marketing', 'mixed']);
export type A2PUseCase = z.infer<typeof A2PUseCase>;

export const A2PStatus = z.enum(['draft', 'submitted', 'pending', 'approved', 'rejected']);
export type A2PStatus = z.infer<typeof A2PStatus>;

/**
 * The business, as a registrar needs it.
 *
 * Every string here is reproduced exactly as the owner gave it. Carriers match
 * the legal name and EIN against tax records, and "Inc" where the records say
 * "Incorporated" is a rejection — so nothing in this path may tidy, expand or
 * correct a value.
 */
export const BrandDetails = z.object({
  legalName: z.string().min(1),
  entityType: z.enum(['sole_proprietor', 'llc', 'corporation', 'partnership']),
  ein: z.string().optional(),
  addressLine1: z.string().min(1),
  addressLine2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().length(2),
  postalCode: z.string().min(1),
  website: z.string().url(),
  contactName: z.string().min(1),
  email: z.string().email(),
  phone: z.string().min(7),
});
export type BrandDetails = z.infer<typeof BrandDetails>;

export const CampaignDetails = z.object({
  useCase: A2PUseCase,
  /** What the programme is, in plain terms. A reviewer reads this. */
  description: z.string().min(40).max(1024),
  /** How someone comes to be on the list. The most scrutinised field there is. */
  optInDescription: z.string().min(40).max(1024),
  /**
   * Real messages, copied from the sequences that were built.
   *
   * Not written for the registrar. A reviewer compares these against actual
   * traffic, and samples that read like samples are themselves a flag.
   */
  sampleMessages: z.array(z.string().min(1).max(1200)).min(2).max(5),
  privacyUrl: z.string().url(),
  termsUrl: z.string().url(),
});
export type CampaignDetails = z.infer<typeof CampaignDetails>;

export const A2PSubmission = z.object({
  brand: BrandDetails,
  campaign: CampaignDetails,
});
export type A2PSubmission = z.infer<typeof A2PSubmission>;

/**
 * One thing standing between this business and a registration.
 *
 * `field` is for code; `says` is for the owner, and it is the half that
 * matters. "business.website: Required" is a schema error. "Carriers follow
 * your website before they approve anything, and we do not have one on file"
 * is something an owner can act on this afternoon.
 */
export interface Gap {
  field: string;
  says: string;
  /** Whether the owner can fix it, or it is waiting on something we do. */
  blocks: 'owner' | 'build';
}

/** What a registrar needs, loosely typed because it is being checked. */
export interface RegistrationInput {
  legalName?: string | null;
  entityType?: string | null;
  ein?: string | null;
  addressLine1?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  website?: string | null;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  /** The published consent wording, so the clause check runs against reality. */
  consentText?: string | null;
  privacyUrl?: string | null;
  termsUrl?: string | null;
  /** Bodies of the messages this client will actually send. */
  sampleMessages?: string[];
}

/**
 * Everything that would make this submission fail, found before sending it.
 *
 * Returned as a list rather than thrown on the first problem, deliberately.
 * An owner who fixes one thing, resubmits, and is told about the next one is
 * an owner having a bad week — and each round trip through carrier review is
 * days. One list, fix it once.
 */
export function registrationGaps(input: RegistrationInput): Gap[] {
  const gaps: Gap[] = [];
  const need = (
    value: string | null | undefined,
    field: string,
    says: string,
    blocks: Gap['blocks'] = 'owner',
  ) => {
    if (!value || !String(value).trim()) gaps.push({ field, says, blocks });
  };

  need(input.legalName, 'legalName',
    'The legal name of the business, exactly as it appears on tax records. Carriers match it character for character.');
  need(input.entityType, 'entityType',
    'Whether the business is a sole proprietorship, an LLC, a corporation or a partnership. It decides which registration applies and how much you may send.');
  need(input.addressLine1, 'addressLine1', 'The registered business address.');
  need(input.city, 'city', 'The city on the registered address.');
  need(input.state, 'state', 'The state on the registered address.');
  need(input.postalCode, 'postalCode', 'The postal code on the registered address.');
  need(input.contactName, 'contactName', 'A named person the carrier can contact about this registration.');
  need(input.email, 'email', 'An email address for that person.');
  need(input.phone, 'phone', 'A phone number for that person.');

  // The one people are surprised by, so it says why.
  need(input.website, 'website',
    'A live website for the business. A carrier opens it before approving anything, and a link that does not resolve is a rejection that costs weeks. A lead capture form is not a substitute.');

  /**
   * EIN, and the exception that matters here.
   *
   * An LLC, corporation or partnership registers with one. A sole proprietor
   * can register without — that is the Sole Proprietor brand, and it is why
   * this product is built around a ~3,000 segment daily ceiling. Demanding an
   * EIN from a sole proprietor would block most of the people this is for.
   */
  if (input.entityType && input.entityType !== 'sole_proprietor') {
    need(input.ein, 'ein',
      'The EIN for the business. Anything other than a sole proprietorship registers with one.');
  }

  need(input.privacyUrl, 'privacyUrl',
    'A published Privacy Policy. It is built by the consent step — that has to run before registration.', 'build');
  need(input.termsUrl, 'termsUrl',
    'Published Terms for the messaging programme. Same step.', 'build');

  /**
   * A URL that exists is not the same as a URL a reviewer can open.
   *
   * This check is here because the obvious implementation gets it wrong: a
   * build can assemble a plausible-looking policy URL out of a base and a
   * slug, and a submission carrying one that resolves to localhost, or to a
   * host nobody outside the office can reach, is refused three weeks later
   * for a reason nobody saw coming.
   *
   * Carriers follow every link on a campaign. A link they cannot open is the
   * same to them as no link.
   */
  for (const [field, url] of [
    ['website', input.website],
    ['privacyUrl', input.privacyUrl],
    ['termsUrl', input.termsUrl],
  ] as const) {
    if (!url) continue;
    if (!isPubliclyReachable(url)) {
      gaps.push({
        field,
        says: `${url} is not somewhere a carrier can reach. A reviewer opens every link on a submission, and one that resolves to localhost or a private address reads to them as a dead link.`,
        blocks: field === 'website' ? 'owner' : 'build',
      });
    }
  }

  if (!input.sampleMessages?.length) {
    gaps.push({
      field: 'sampleMessages',
      says: 'At least two real messages this business will send. They come from the follow-up that gets built, so a registration with nothing to show is a registration before there is a programme.',
      blocks: 'build',
    });
  } else if (input.sampleMessages.length < 2) {
    gaps.push({
      field: 'sampleMessages',
      says: 'Carriers want at least two sample messages, and one sequence step only gives one.',
      blocks: 'build',
    });
  }

  /**
   * The published wording, against the clause list the campaign is judged on.
   *
   * This is the most common rejection there is, and it is entirely avoidable:
   * the opt-in box, the Privacy Policy and the Terms have to carry the same
   * clauses, and a reviewer checks. The same list gates `consent.enable` and
   * the generated policy pages, so all three cannot drift apart.
   */
  if (input.consentText) {
    const missing = REQUIRED_SMS_CLAUSES.filter((c) => !c.test.test(input.consentText!));
    for (const clause of missing) {
      gaps.push({
        field: 'consentText',
        says: `The consent wording does not mention ${clause.name}. Carriers look for it, and its absence is the most common reason a campaign is refused.`,
        blocks: 'build',
      });
    }
  }

  return gaps;
}

/**
 * Could someone outside this network open it?
 *
 * Deliberately crude, and erring towards refusing. A false positive costs a
 * conversation; a false negative costs the client a carrier review cycle.
 */
export function isPubliclyReachable(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (host === '::1' || host === '0.0.0.0') return false;
  // Private ranges, and any bare IP — a carrier wants a domain, and a public
  // IP that happens to resolve is still not a business's website.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  // A hostname with no dot is not resolvable from outside a network.
  if (!host.includes('.')) return false;
  return true;
}

/** What a registration is waiting on, as the agent reads it: theirs first. */
export function gapsText(gaps: Gap[]): string | null {
  if (!gaps.length) return null;
  return [...gaps.filter((g) => g.blocks === 'owner'), ...gaps.filter((g) => g.blocks === 'build')]
    .map((g) => g.says)
    .join('\n');
}

/** Ready to send? Sugar over registrationGaps, for a call site that only asks. */
export const canRegister = (input: RegistrationInput): boolean =>
  registrationGaps(input).length === 0;

/**
 * The tier a successful registration would most likely produce.
 *
 * "Most likely" is doing real work in that sentence. A standard brand's
 * throughput is set by a trust score the registrar assigns after it has looked
 * at the business, and nothing here can know it in advance — so this is what
 * to expect, not what will be granted, and the value that actually sizes
 * sequences is the one written back after the decision.
 */
export function expectedTier(entityType: string | null | undefined, hasEin: boolean) {
  if (!entityType) return 'unregistered' as const;
  if (entityType === 'sole_proprietor' && !hasEin) return 'sole_proprietor' as const;
  return hasEin ? ('low_volume_standard' as const) : ('unregistered' as const);
}

/** True when an EIN was given: nine digits, however they were typed. */
export const hasEin = (ein: string | null | undefined): boolean =>
  String(ein ?? '').replace(/\D/g, '').length === 9;

/**
 * Which registration an agent gets, decided once, here.
 *
 * Twilio's rule, from its Sole Proprietor guide: that registration is "only
 * intended for customers in the US and Canada who do not have a tax ID". A
 * sole proprietor who has an EIN, and every LLC (all US LLCs have one), must
 * register as a Low-Volume Standard brand instead, and one registered the
 * wrong way pays the fees again and re-registers.
 *
 * Everyone with an EIN gets Low-Volume Standard: a few thousand texts a day is
 * what an agent sends, and it is the cheaper campaign ($1.50 a month against
 * $10 for a standard one).
 */
export function registrationKind(
  entityType: string | null | undefined,
  ein: string | null | undefined,
): 'sole_proprietor' | 'low_volume' {
  return entityType === 'sole_proprietor' && !hasEin(ein) ? 'sole_proprietor' : 'low_volume';
}

/**
 * The sending tier an agent is sized against before their registration comes
 * back. Never 'unregistered': that tier allows nothing, and a sequence sized
 * against it could not be built at all. A registration that cannot go ahead
 * (an LLC with no EIN) is stopped by registrationGaps, not by this.
 */
export function claimedTier(
  entityType: string | null | undefined,
  ein: string | null | undefined,
): 'sole_proprietor' | 'low_volume_standard' {
  return registrationKind(entityType, ein) === 'sole_proprietor' ? 'sole_proprietor' : 'low_volume_standard';
}

/** The positions Twilio accepts for the person registering a business with an EIN. */
export const JOB_POSITIONS = ['CEO', 'Director', 'GM', 'VP', 'CFO', 'General Counsel', 'Other'] as const;

/** Twilio's limit on a campaign's description of how people opt in. */
const MESSAGE_FLOW_MAX = 2048;

/**
 * How people opt in, as the carriers are told it.
 *
 * The Builder writes the first sentence or two, because that is a judgement
 * about this business. The rest is fact, so code writes it: where the form is,
 * that both boxes are optional and unticked, and the exact wording beside each
 * one. A reviewer looks for all of that here, and our first campaign was
 * refused for a missing opt-in path (Twilio 30909).
 *
 * If the two together run over Twilio's limit, it is the Builder's sentences
 * that are cut, never a fact.
 */
export function messageFlow(input: {
  description: string;
  formUrl: string;
  marketingText: string;
  transactionalText: string;
  privacyUrl: string;
  termsUrl: string;
}): string {
  const facts = [
    `People opt in on our contact form at ${input.formUrl}.`,
    'It has two separate checkboxes. Both are optional and unticked, and the form can be sent without them.',
    `Checkbox 1, texts about coverage and offers: "${input.marketingText.trim()}"`,
    `Checkbox 2, texts about their enquiry and appointments: "${input.transactionalText.trim()}"`,
    `Privacy Policy: ${input.privacyUrl}`,
    `Terms of Service: ${input.termsUrl}`,
  ].join(' ');
  const room = MESSAGE_FLOW_MAX - facts.length - 1;
  const own = input.description.trim();
  if (room < 40) return facts.slice(0, MESSAGE_FLOW_MAX);
  return `${own.length > room ? `${own.slice(0, room - 3).trimEnd()}...` : own} ${facts}`;
}

/**
 * The samples a campaign is reviewed on, from the messages that were built.
 *
 * The words are the real ones. Only the merge fields change, to the square
 * brackets Twilio asks for: "Hi {{first_name}}" is "Hi [first name]". Twilio
 * refuses a sample under 20 or over 1,024 characters, so those are left out
 * rather than sent to fail, and it takes at most five.
 */
export function campaignSamples(bodies: string[]): string[] {
  return bodies
    .map((body) =>
      body.replace(/\{\{?\s*([a-z0-9_]+)\s*\}?\}/gi, (_, name: string) => `[${name.replace(/_/g, ' ')}]`).trim(),
    )
    .filter((body) => body.length >= 20 && body.length <= 1024)
    .slice(0, 5);
}
