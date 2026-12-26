import {
  AGENT_TERMS_TEXT,
  AGENT_TERMS_VERSION,
  JOB_POSITIONS,
  claimedTier,
  gapsText,
  hasEin,
  isPubliclyReachable,
  registrationGaps,
  registrationKind,
} from '@monabright/shared';
import type { OrgDb } from '@monabright/db';
import type { CampaignSubmission, RegistrationKind } from './registration.js';
import { toE164 } from './phone.js';

/**
 * What a registration still needs from the agent, and where they give it.
 *
 * Sage collects the business details while it builds. Carriers also ask for
 * things a build does not need (a title and a position for a business with an
 * EIN, the cell to confirm a Sole Proprietor on), and an agent may have built
 * before they had a website. All of it is asked for in one place, the Texting
 * page in their CRM, and nothing is sent to Twilio until it is complete.
 *
 * Whatever is on file can be corrected there until it has gone to Twilio, and
 * again after the carriers refuse the business.
 */

export interface BrandPayload {
  entityType?: string | null;
  legalName?: string | null;
  ein?: string | null;
  website?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  businessTitle?: string | null;
  jobPosition?: string | null;
}

export interface RegistrationRow {
  id: string;
  status: string;
  brand_id: string | null;
  campaign_id: string | null;
  messaging_service_sid: string | null;
  customer_profile_sid: string | null;
  a2p_profile_sid: string | null;
  phone_number_sid: string | null;
  number_attached_at: string | null;
  subaccount_sid: string | null;
  mobile_phone: string | null;
  phone_code_sent_at: string | null;
  phone_confirmed_at: string | null;
  blocked_on?: string | null;
  /** When the agent sent it for approval; null while they are still on it. */
  ready_at?: string | null;
  /** The part being corrected, on a new attempt after a rejection. */
  correcting?: 'brand' | 'campaign' | null;
  payload: {
    brand?: BrandPayload;
    campaign?: CampaignSubmission;
    /** What the build said about the programme, in its own words. */
    program?: { useCase: string; description: string; optInDescription: string };
  } | null;
}

/**
 * How a hold put on by Twilio's own check begins. The agent clears one of
 * these by changing what it names; a hold put on by our own completeness check
 * is cleared by the details being completed.
 */
export const TWILIO_CHECK_PREFIX = 'Twilio could not accept the business details: ';

/** The registration kind of a row, from what was submitted. */
export const kindOf = (row: Pick<RegistrationRow, 'payload'>): RegistrationKind =>
  registrationKind(row.payload?.brand?.entityType, row.payload?.brand?.ein);

export type DetailKey =
  | 'legalName'
  | 'entityType'
  | 'website'
  | 'ein'
  | 'contactName'
  | 'email'
  | 'phone'
  | 'mobile'
  | 'businessTitle'
  | 'jobPosition'
  | 'addressLine1'
  | 'addressLine2'
  | 'city'
  | 'state'
  | 'postalCode';

export interface DetailField {
  key: DetailKey;
  label: string;
  /** The same thing as the assistant asks for it. */
  ask: string;
  /** What is on file, or a suggestion. */
  value: string;
  help?: string;
  /** Present when the answer is one of a fixed list. */
  options?: string[];
  optional?: boolean;
}

const words = (v: string): string | null => v.trim().replace(/\s+/g, ' ').slice(0, 100) || null;
const usPhone = (v: string): string | null => {
  const e164 = toE164(v);
  return e164 && /^\+1\d{10}$/.test(e164) ? e164 : null;
};

/** The agent's own website, whole. Null when a carrier could not open it, or when it is ours. */
export function ownWebsite(raw: string): string | null {
  const typed = raw.trim();
  if (!typed || /\s/.test(typed)) return null;
  const url = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`;
  if (!isPubliclyReachable(url)) return null;
  const host = new URL(url).hostname.toLowerCase();
  try {
    // A page of this product is not the business's own website.
    if (host === new URL(process.env.PUBLIC_BASE_URL ?? '').hostname.toLowerCase()) return null;
  } catch {
    // No public address configured: nothing to compare with.
  }
  return url;
}

const ENTITY: Record<string, string> = {
  sole_proprietor: 'Sole proprietor',
  llc: 'LLC',
  corporation: 'Corporation',
  partnership: 'Partnership',
};

/** One entry per detail: how it is asked for, why, and what counts as an answer. */
const DETAILS: Record<
  DetailKey,
  {
    label: string;
    ask: string;
    help?: string;
    options?: string[];
    read(raw: string): string | null;
    /** What is stored, as a person reads it. */
    show?(stored: string): string;
    wrong: string;
  }
> = {
  legalName: {
    label: 'Legal business name',
    ask: 'What is the legal name of your business?',
    help: 'Exactly as on your tax records, down to “LLC” or “Inc.” Carriers compare it letter by letter. With no registered business, this is your own full name.',
    read: words,
    wrong: 'Enter the legal name of the business.',
  },
  entityType: {
    label: 'Type of business',
    ask: 'What type of business is it?',
    help: 'No registered company? Choose Sole proprietor: you register under your own name, and no EIN is needed.',
    options: Object.values(ENTITY),
    read: (v) => Object.keys(ENTITY).find((k) => k === v.trim() || ENTITY[k] === v.trim()) ?? null,
    show: (v) => ENTITY[v] ?? v,
    wrong: 'Choose the type of business from the list.',
  },
  website: {
    label: 'Your business website',
    ask: 'What is your business website?',
    help: 'Carriers open it before they approve you, so it has to be live and about your business. I will check that it opens.',
    read: ownWebsite,
    wrong: 'Enter the address of your own live website, like https://yourbusiness.com.',
  },
  ein: {
    label: 'EIN',
    ask: 'What is your EIN?',
    help: 'The nine-digit tax number the IRS gave the business, never your Social Security number. It has to belong to the legal name above.',
    read: (v) => (hasEin(v) ? v.replace(/\D/g, '').replace(/^(\d{2})(\d{7})$/, '$1-$2') : null),
    wrong: 'An EIN is nine digits, like 12-3456789.',
  },
  contactName: {
    label: 'Your first and last name',
    ask: 'Who should the carriers have as the contact person?',
    help: 'Your own first and last name.',
    read: (v) => (/\S\s+\S/.test(v.trim()) ? words(v) : null),
    wrong: 'Enter both your first and last name.',
  },
  email: {
    label: 'Email',
    ask: 'Which email address should be on the registration?',
    help: 'One you read. Carriers refuse temporary addresses.',
    read: (v) => (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim()) ? v.trim() : null),
    wrong: 'That email does not look right.',
  },
  phone: {
    label: 'Phone',
    ask: 'Which phone number should be on the registration?',
    help: 'Your business number. A landline is fine.',
    read: usPhone,
    wrong: 'Enter a US or Canadian phone number, like (555) 555-5555.',
  },
  mobile: {
    label: 'Your cell number',
    ask: 'What is your own cell number?',
    help: 'You are registering without an EIN, so the carriers confirm it by texting this cell. It must be a real mobile number, not one from a texting app.',
    read: usPhone,
    wrong: 'Enter a US or Canadian mobile number, like (555) 555-5555.',
  },
  businessTitle: {
    label: 'Your title in the business',
    ask: 'What is your title in the business?',
    help: 'For example Owner.',
    read: words,
    wrong: 'Enter your title in the business, for example Owner.',
  },
  jobPosition: {
    label: 'Your position',
    ask: 'Which of these is closest to your position?',
    help: 'The closest one on the carriers’ list.',
    options: [...JOB_POSITIONS],
    read: (v) => JOB_POSITIONS.find((p) => p === v.trim()) ?? null,
    wrong: 'Choose your position from the list.',
  },
  addressLine1: {
    label: 'Business street address',
    ask: 'What is the street address of the business?',
    help: 'The address on your tax records. It is checked against the US Postal Service.',
    read: words,
    wrong: 'Enter the street address of the business.',
  },
  addressLine2: { label: 'Suite or unit', ask: 'Is there a suite or unit number?', read: words, wrong: '' },
  city: { label: 'City', ask: 'Which city is that in?', read: words, wrong: 'Enter the city.' },
  state: {
    label: 'State',
    ask: 'Which state? Two letters, like TX.',
    read: (v) => (/^[a-z]{2}$/i.test(v.trim()) ? v.trim().toUpperCase() : null),
    wrong: 'Enter the two-letter state, like TX.',
  },
  postalCode: {
    label: 'ZIP code',
    ask: 'And the ZIP code?',
    read: (v) => (/^\d{5}(-\d{4})?$/.test(v.trim()) ? v.trim() : null),
    wrong: 'Enter the ZIP code, like 75201.',
  },
};

/** Where each detail is kept on the org, so the rest of the product agrees with it. */
const ORG_COLUMN: Partial<Record<DetailKey, string>> = {
  legalName: 'legal_name',
  entityType: 'entity_type',
  website: 'website',
  ein: 'ein',
  contactName: 'contact_name',
  email: 'contact_email',
  phone: 'contact_phone',
  addressLine1: 'address_line1',
  addressLine2: 'address_line2',
  city: 'city',
  state: 'state',
  postalCode: 'postal_code',
};

const COMMON: DetailKey[] = [
  'website',
  'contactName',
  'email',
  'phone',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'postalCode',
];

/** What this kind of registration is made of, in the order it is asked. */
const detailsFor = (kind: RegistrationKind): DetailKey[] => [
  'legalName',
  'entityType',
  'ein',
  ...(kind === 'sole_proprietor' ? (['mobile'] as const) : (['businessTitle', 'jobPosition'] as const)),
  ...COMMON,
];

/** What may be left empty: a sole proprietor registers without an EIN when they have none. */
const isOptional = (key: DetailKey, entityType: string | null | undefined): boolean =>
  key === 'addressLine2' || (key === 'ein' && entityType === 'sole_proprietor');

const onFile = (row: RegistrationRow, key: DetailKey): string =>
  String((key === 'mobile' ? row.mobile_phone : row.payload?.brand?.[key]) ?? '');

/**
 * Nothing the agent types can reach Twilio any more: the last profile has
 * gone. A business the carriers refused is open again, and corrected in place.
 */
export const alreadySent = (row: RegistrationRow): boolean =>
  (row.status !== 'draft' && row.status !== 'blocked') ||
  (row.correcting !== 'brand' && Boolean(row.a2p_profile_sid || row.brand_id));

/** Held because Twilio's own check refused a detail, rather than for a missing one. */
export const refusedByTwilio = (row: RegistrationRow): boolean =>
  row.status === 'blocked' && (row.blocked_on ?? '').startsWith(TWILIO_CHECK_PREFIX);

/** The details still missing, or on file in a form Twilio would refuse. */
export function missingDetails(row: RegistrationRow): DetailKey[] {
  if (alreadySent(row)) return [];
  return detailsFor(kindOf(row)).filter(
    (key) =>
      // Given but unreadable still has to be corrected; only an empty one may stay.
      !(isOptional(key, row.payload?.brand?.entityType) && !onFile(row, key)) && !DETAILS[key].read(onFile(row, key)),
  );
}

function field(row: RegistrationRow, key: DetailKey, suggested = ''): DetailField {
  const { label, ask, help, options, show } = DETAILS[key];
  const stored = onFile(row, key);
  return {
    key,
    label,
    ask,
    value: (stored && show ? show(stored) : stored) || suggested,
    ...(help ? { help } : {}),
    ...(options ? { options } : {}),
    ...(isOptional(key, row.payload?.brand?.entityType) ? { optional: true } : {}),
  };
}

/** What the agent still has to give, in the order it is asked. */
export const detailFields = (row: RegistrationRow, suggestedMobile: string | null = null): DetailField[] =>
  missingDetails(row).map((key) => field(row, key, key === 'mobile' ? (suggestedMobile ?? '') : ''));

/**
 * Everything on file, for the agent to check before it is sent, and to correct
 * when Twilio refused something: its words do not always say which detail.
 */
export const allDetails = (row: RegistrationRow): DetailField[] =>
  detailsFor(kindOf(row)).map((key) => field(row, key));

/** Whether this account has agreed to the current terms. */
export async function termsAccepted(db: OrgDb): Promise<boolean> {
  return Boolean(await db.selectOne('terms_acceptances', { version: AGENT_TERMS_VERSION }));
}

/** Who agreed, as the request that carried it shows. */
export interface AcceptedBy {
  userId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

/** Records the agreement, in the words that were on the screen. Once per version. */
export async function acceptTerms(db: OrgDb, by: AcceptedBy): Promise<void> {
  if (await termsAccepted(db)) return;
  await db.insert('terms_acceptances', {
    version: AGENT_TERMS_VERSION,
    wording: AGENT_TERMS_TEXT,
    user_id: by.userId ?? null,
    ip: by.ip ?? null,
    user_agent: by.userAgent?.slice(0, 400) ?? null,
  });
}

/**
 * Saves what the agent typed, and puts the registration back in the queue when
 * nothing is missing any more.
 *
 * Only while Twilio has not been given the last of it: after that, changing a
 * detail here would change nothing there.
 */
export async function saveRegistrationDetails(
  db: OrgDb,
  typed: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const row =
    (await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'draft' })) ??
    (await db.selectOne<RegistrationRow>('a2p_registrations', { status: 'blocked' }));
  if (!row) return { ok: false, error: 'There is no registration waiting for details.' };
  if (alreadySent(row)) {
    return { ok: false, error: 'These details have already been sent to the carriers and cannot be changed here.' };
  }

  const entityType =
    'entityType' in typed ? DETAILS.entityType.read(String(typed.entityType ?? '')) : row.payload?.brand?.entityType;
  const changed: Partial<Record<DetailKey, string | null>> = {};
  for (const key of Object.keys(DETAILS) as DetailKey[]) {
    if (!(key in typed)) continue;
    const raw = String(typed[key] ?? '');
    const value = DETAILS[key].read(raw);
    if (!value && !(isOptional(key, entityType) && !raw.trim())) return { ok: false, error: DETAILS[key].wrong };
    // Compared in the same form, so "(214) 555-0101" saved again is no change.
    if (value !== DETAILS[key].read(onFile(row, key))) changed[key] = value;
  }
  const keys = Object.keys(changed) as DetailKey[];
  if (!keys.length) {
    return refusedByTwilio(row)
      ? { ok: false, error: 'Nothing was changed. Correct the detail the carriers could not accept, then save.' }
      : { ok: true };
  }

  // The description the build wrote names the business. Under a new name it
  // would describe somebody else, and carriers compare the two.
  const program = row.payload?.program;
  const was = row.payload?.brand?.legalName?.trim();
  const renamed = (text: string) => (was && changed.legalName ? text.split(was).join(changed.legalName) : text);

  const { mobile, ...business } = changed;
  const brand: BrandPayload = { ...row.payload?.brand, ...business };
  const campaign = row.payload?.campaign ?? {};
  const consent = await db.selectOne<{ consent_text: string | null }>('forms', { slug: 'consent' });
  const waitingOn = gapsText(
    registrationGaps({
      ...brand,
      consentText: consent?.consent_text ?? null,
      privacyUrl: String(campaign.privacyUrl ?? ''),
      termsUrl: String(campaign.termsUrl ?? ''),
      sampleMessages: Array.isArray(campaign.sampleMessages) ? campaign.sampleMessages.map(String) : [],
    }),
  );

  // An EIN given, or taken away, is the other kind of registration.
  const otherKind = kindOf({ payload: { brand } }) !== kindOf(row);
  await db.update('a2p_registrations', row.id, {
    payload: {
      ...row.payload,
      brand,
      ...(program
        ? { program: { ...program, description: renamed(program.description), optInDescription: renamed(program.optInDescription) } }
        : {}),
    },
    ...(mobile ? { mobile_phone: mobile } : {}),
    ...(row.correcting === 'brand'
      ? // The refused brand is corrected in place, unless it was the wrong kind.
        otherKind
        ? { correcting: null, brand_id: null, a2p_profile_sid: null, customer_profile_sid: null }
        : {}
      : // A profile already made carries the old details. Making it again is free.
        Object.keys(business).length
        ? { customer_profile_sid: null }
        : {}),
    status: waitingOn ? 'blocked' : 'draft',
    blocked_on: waitingOn,
    // Sent for approval as it was; changed, it is looked at again.
    ready_at: null,
  });

  const org: Record<string, unknown> = {};
  for (const key of keys) {
    const column = ORG_COLUMN[key];
    if (column) org[column] = changed[key];
  }
  if ('ein' in changed || changed.entityType) org.brand_tier = claimedTier(brand.entityType, brand.ein);
  if (Object.keys(org).length) await db.update('orgs', db.orgId, org);
  return { ok: true };
}
