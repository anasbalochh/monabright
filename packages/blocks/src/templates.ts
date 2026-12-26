/**
 * Follow-up wording, written once and tested, not generated per build.
 *
 * The Builder used to write every message of every sequence itself: 1,200 to
 * 3,800 output tokens and 13 to 37 seconds a plan, and what came out had real
 * faults — an email that said "this is my last message" followed by another
 * one, an alert to the owner's phone that was addressed to the lead ("still
 * here if you need me"), no opt-out line on the first text. The architecture
 * asks for a Builder that "composes from known building blocks rather than
 * generating configuration freely"; message wording is the block that was
 * still being generated.
 *
 * Each template follows a pattern from the Workflow Build Library (cadence and
 * purpose per step), and keeps its rules:
 *   - the first text says who is writing and carries STOP (carriers)
 *   - no claims about products, tax or health (WFB-RUL-011)
 *   - a nudge to the owner names the contact and the reason (WFB-RUL-004)
 *   - the last message to the contact really is the last
 *
 * Placeholders: {first_name} is filled per contact when a step sends;
 * {{owner}} and {{business}} are filled here, when the plan is made.
 *
 * `waitHours` is the gap before the step, as sequence.create reads it.
 */

export interface TemplateStep {
  waitHours: number;
  audience: 'contact' | 'owner';
  subject?: string;
  body: string;
}

export interface SequenceTemplate {
  id: string;
  /** The library pattern it follows. */
  pattern: string;
  useWhen: string;
  sms?: TemplateStep[];
  email?: TemplateStep[];
}

const c = (waitHours: number, body: string, subject?: string): TemplateStep => ({
  waitHours,
  audience: 'contact',
  body,
  ...(subject ? { subject } : {}),
});
const o = (waitHours: number, body: string): TemplateStep => ({ waitHours, audience: 'owner', body });

export const SEQUENCE_TEMPLATES: SequenceTemplate[] = [
  {
    id: 'new_lead',
    pattern: 'WFB-ARC-002',
    useWhen: 'A new or bought lead who asked about coverage and has not been reached yet. Speed matters.',
    sms: [
      c(0, "Hi {first_name}, it's {{owner}} with {{business}}. You asked about coverage, so I wanted to reach out. When is a good time for a quick call? Reply STOP to opt out."),
      c(24, "Hi {first_name}, {{owner}} again. Happy to work around your schedule. Is a morning or an evening call easier this week?"),
      c(48, "{first_name}, I don't want your request to slip through the cracks. Reply with a time and I'll call you then."),
      o(24, '{first_name} has not replied to 3 messages since asking about coverage. A call from you today is the best next step.'),
      c(72, "Hi {first_name}, I'll leave this open for now. Whenever you're ready to look at your options, just reply here. - {{owner}}"),
    ],
    email: [
      c(0, "Hi {first_name},\n\nThanks for reaching out. I'm {{owner}} with {{business}}, and I'll be the one helping you.\n\nThe easiest next step is a short call so I can understand what you're looking for and answer your questions. Just reply with a couple of times that suit you.\n\n{{owner}}\n{{business}}", 'About your coverage question'),
      c(48, "Hi {first_name},\n\nI wanted to make sure my last note reached you. If a call isn't convenient right now, you're welcome to reply here with any questions and I'll answer them by email.\n\n{{owner}}", 'Checking in'),
      c(72, "Hi {first_name},\n\nIs getting your coverage sorted still on your list? If the timing isn't right, that's completely fine. Tell me when would be better and I'll check back then.\n\n{{owner}}", 'A quick question'),
      o(24, '{first_name} has not answered 3 emails about coverage. Worth a call if you have their number.'),
      c(96, "Hi {first_name},\n\nI don't want to fill your inbox, so this is my last note for now. Whenever you're ready, reply to this email and we'll pick it up from there.\n\n{{owner}}\n{{business}}", "I'll leave this with you"),
    ],
  },
  {
    id: 'warm_referral',
    pattern: 'WFB-ARC-002',
    useWhen: 'Someone referred by a client, or who already talked with the owner about coverage.',
    sms: [
      c(0, "Hi {first_name}, it's {{owner}} with {{business}}. Thanks for being open to a conversation. Is there a good time this week for a quick call? Reply STOP to opt out."),
      c(48, 'Hi {first_name}, just following up. Happy to fit around your schedule. What day works best for you?'),
      c(120, "{first_name}, I'll leave this open. Reply any time and we'll find a moment that suits you. - {{owner}}"),
      o(552, '{first_name} went quiet after the referral follow-up about three weeks ago. Worth one personal call.'),
    ],
    email: [
      c(0, "Hi {first_name},\n\nThanks for being open to a conversation. I'm {{owner}} with {{business}}.\n\nWould a short call this week work? Reply with a time that suits you and I'll call then.\n\n{{owner}}\n{{business}}", 'Good to connect'),
      c(48, "Hi {first_name},\n\nJust following up on my note. I'm happy to work around your schedule, whenever suits you.\n\n{{owner}}", 'Following up'),
      c(120, "Hi {first_name},\n\nI'll leave this with you for now. Reply whenever you're ready and we'll find a time.\n\n{{owner}}", 'Whenever you are ready'),
      o(552, '{first_name} went quiet after the referral follow-up about three weeks ago. Worth one personal call.'),
    ],
  },
  {
    /**
     * After a meeting they came to — a BPM, a presentation, a workshop.
     * Seen in a Chrome run: BPM guests got the new-lead wording, "You asked
     * about coverage", which a guest at a business presentation did not.
     */
    id: 'event_guest',
    pattern: 'WFB-ARC-002',
    useWhen: 'A guest who came to a BPM, business presentation, workshop or event, followed up in the days after.',
    sms: [
      c(0, "Hi {first_name}, it's {{owner}} with {{business}}. Great to have you at the meeting. What stood out to you most? Reply STOP to opt out."),
      c(48, 'Hi {first_name}, {{owner}} here. Happy to answer any questions from the presentation. Would a quick call this week work?'),
      c(72, "{first_name}, I'd love to hear what you thought. Is a short call easier in the morning or the evening?"),
      o(24, '{first_name} came to your meeting and has not replied to 3 messages. A personal call from you is the best next step.'),
      c(72, "Hi {first_name}, I'll leave this open for now. Whenever you want to pick it up, just reply here. - {{owner}}"),
    ],
    email: [
      c(0, "Hi {first_name},\n\nThank you for coming to the meeting. I'm {{owner}} with {{business}}.\n\nI'd love to hear what stood out to you, and to answer anything the presentation left open. Just reply here.\n\n{{owner}}\n{{business}}", 'Thanks for coming'),
      c(48, "Hi {first_name},\n\nIf any questions came up after the meeting, I'm happy to go through them on a short call. Reply with a time that suits you.\n\n{{owner}}", 'Any questions?'),
      o(72, '{first_name} came to your meeting and has not answered 2 emails. Worth a call if you have their number.'),
      c(96, "Hi {first_name},\n\nI'll leave this with you for now. Whenever you want to pick it up, reply to this email.\n\n{{owner}}\n{{business}}", "I'll leave this with you"),
    ],
  },
  {
    id: 'no_show',
    pattern: 'WFB-ARC-005',
    useWhen: 'A lead who did not turn up to a booked appointment. Starts when they are moved to a No Show stage.',
    sms: [
      c(0, "Hi {first_name}, sorry we missed each other today. Life happens! Reply with a time that suits you and I'll rebook. - {{owner}}. Reply STOP to opt out."),
      c(48, 'Hi {first_name}, checking back in. Would another day this week work for a quick call?'),
      o(72, '{first_name} missed their appointment and has not replied to 2 messages. Call them directly today.'),
    ],
    email: [
      c(0, "Hi {first_name},\n\nSorry we missed each other. It happens! Reply with a time that suits you and I'll set up a new call.\n\n{{owner}}", 'Sorry we missed each other'),
      c(48, "Hi {first_name},\n\nJust checking back in. Would another day this week work?\n\n{{owner}}", 'Another time?'),
      o(72, '{first_name} missed their appointment and has not replied to 2 emails. Call them directly today.'),
    ],
  },
  {
    id: 'thinking_it_over',
    pattern: 'WFB-ARC-006',
    useWhen: 'A lead who heard the options and asked for time to think. Starts when moved to a Thinking It Over stage.',
    sms: [
      c(72, 'Hi {first_name}, checking in like I promised. Have any questions come up since we spoke? - {{owner}}. Reply STOP to opt out.'),
      c(96, "No pressure, {first_name}. I'm keeping you in mind, and I'm here if you want to go over anything again."),
      c(168, "Hi {first_name}, I'll give you some space. When you're ready to pick this back up, just reply here."),
      o(720, 'About six weeks ago {first_name} said they wanted to think it over. Worth a personal check-in.'),
    ],
    email: [
      c(72, "Hi {first_name},\n\nChecking in like I promised. Have any questions come up since we spoke? I'm happy to go over anything again.\n\n{{owner}}", 'Checking in'),
      c(96, "Hi {first_name},\n\nNo pressure at all. I'm keeping you in mind, and I'm here whenever you want to talk it through.\n\n{{owner}}", 'Here when you need me'),
      c(168, "Hi {first_name},\n\nI'll give you some space. When you're ready to pick this back up, just reply to this email.\n\n{{owner}}", "I'll give you some space"),
      o(720, 'About six weeks ago {first_name} said they wanted to think it over. Worth a personal check-in.'),
    ],
  },
  {
    id: 'new_client',
    pattern: 'WFB-ARC-007',
    useWhen: 'A client whose policy has just been written. Starts when moved to a Won / Issued / Sold stage.',
    /**
     * The first three months after the sale, not the first week.
     *
     * It was two texts over seven days, while Sage told the agent what the
     * brief describes — staying warm with a client long after the sale — and
     * the summary promised "touches over the next year". Ninety days is as far
     * as a sequence reaches (no gap over thirty days); the anniversary is the
     * annual_review template's job.
     */
    email: [
      c(0, "Hi {first_name},\n\nThank you for trusting {{business}}. I'm glad to be working with you.\n\nIf anything changes, such as your address, your beneficiaries, or a question about your policy, just reply to this email and I'll help.\n\n{{owner}}\n{{business}}", 'Welcome, {first_name}'),
      c(168, "Hi {first_name},\n\nA quick check that everything is in order on your side. If any paperwork or questions came up, reply here and I'll sort it out.\n\n{{owner}}", 'Anything I can help with?'),
      c(552, "Hi {first_name},\n\nIt's been about a month. I hope everything with your policy is as you expected. If anything in your life has changed, a new address, a new job, a new family member, tell me and I'll make sure your coverage still fits.\n\n{{owner}}", 'Checking in'),
      c(720, "Hi {first_name},\n\nThank you again for trusting me. If you know someone who could use a hand looking at their coverage, I'm always glad to help.\n\n{{owner}}\n{{business}}", 'Thank you again'),
    ],
    sms: [
      c(0, "Hi {first_name}, it's {{owner}} with {{business}}. Thank you for trusting me with your coverage. If anything changes, just reply here. Reply STOP to opt out."),
      c(168, 'Hi {first_name}, a quick check that everything is in order. Any questions about your policy, just reply. - {{owner}}'),
      c(552, "Hi {first_name}, it's been about a month. Is everything with your policy as you expected? I'm here for any questions. - {{owner}}"),
      c(720, "Hi {first_name}, {{owner}} here. If anything has changed lately, a new address, a new job, a new family member, tell me and I'll make sure your coverage still fits."),
      c(720, "Hi {first_name}, thank you again for trusting me. If you know someone who could use a hand looking at their coverage, I'm always glad to help. - {{owner}}"),
    ],
  },
  {
    id: 'annual_review',
    pattern: 'WFB-ARC-009',
    useWhen: "A client's policy anniversary. Needs a date field on the contact and a date trigger.",
    sms: [
      c(0, "Hi {first_name}, it's {{owner}} with {{business}}. Your policy anniversary is coming up. Could we set up 15 minutes to make sure it still fits? Reply with a good time. Reply STOP to opt out."),
      o(48, "{first_name}'s policy anniversary is here and they have not booked a review. A call is the next step."),
      o(120, "Reminder: {first_name}'s annual review. If you already reached out, ignore this."),
    ],
    email: [
      c(0, "Hi {first_name},\n\nYour policy anniversary is coming up. It's a good moment for a 15-minute review to make sure your coverage still fits your life. Reply with a time that suits you.\n\n{{owner}}\n{{business}}", 'Your annual policy review'),
      o(48, "{first_name}'s policy anniversary is here and they have not booked a review. A call is the next step."),
    ],
  },
  {
    id: 'birthday',
    pattern: 'WFB-ARC-010',
    useWhen: "A client's or an agent's birthday. Needs a birthday field and a birthday trigger.",
    sms: [
      c(0, 'Happy birthday, {first_name}! Wishing you a wonderful year ahead. - {{owner}}. Reply STOP to opt out.'),
      o(0, "It's {first_name}'s birthday today. A quick call means more than a text."),
    ],
    email: [
      c(0, "Hi {first_name},\n\nHappy birthday! Wishing you a wonderful year ahead.\n\n{{owner}}\n{{business}}", 'Happy birthday, {first_name}!'),
      o(0, "It's {first_name}'s birthday today. A quick call means more than an email."),
    ],
  },
  {
    id: 'recruit_onboarding',
    pattern: 'WFB-ARC-012',
    useWhen: 'A new recruit joining the team who still needs to get licensed. For team leaders.',
    sms: [
      c(0, "Welcome to the team, {first_name}! I'm glad you're here. Your first step is getting licensed. Reply any time you have a question. - {{owner}}. Reply STOP to opt out."),
      c(168, "Hi {first_name}, how is the licensing study going? Anything I can help with this week?"),
      o(168, "Check in with {first_name} on their licensing progress. It's been two weeks since they joined."),
      c(168, '{first_name}, three weeks in. If the exam is booked, let me know the date so I can help you prepare.'),
    ],
    email: [
      c(0, "Hi {first_name},\n\nWelcome to the team! I'm glad you're here. Your first step is getting licensed, and I'm here to help with anything along the way.\n\n{{owner}}", 'Welcome to the team'),
      c(168, "Hi {first_name},\n\nHow is the licensing study going? Tell me if anything is getting in the way and we'll sort it out.\n\n{{owner}}", 'How is it going?'),
      o(168, "Check in with {first_name} on their licensing progress. It's been two weeks since they joined."),
    ],
  },
];

export function templateById(id: string): SequenceTemplate | undefined {
  return SEQUENCE_TEMPLATES.find((t) => t.id === id);
}

/** A business name as a person would say it: "Hill Financial Group", not "…, LLC". */
export function speakableBusiness(legalName: string): string {
  return legalName.replace(/[,\s]+(llc|l\.l\.c\.|inc\.?|incorporated|corp\.?|corporation|co\.?|ltd\.?|pllc|lp|llp)$/i, '').trim() || legalName;
}

/**
 * A template's steps for one channel, with the owner and business filled in.
 * Returns null when the template has no version for that channel.
 */
export function expandTemplate(
  id: string,
  channel: 'sms' | 'email',
  who: { owner: string; business: string },
): TemplateStep[] | null {
  const template = templateById(id);
  const steps = template?.[channel];
  if (!steps) return null;
  // An agent whose business carries their own name is not "Charles with
  // Charles", and does not sign twice.
  const same = who.owner.trim().toLowerCase() === who.business.trim().toLowerCase();
  const once = (s: string) =>
    same ? s.replace(/\{\{owner\}\} with \{\{business\}\}|\{\{owner\}\}\n\{\{business\}\}/g, '{{owner}}') : s;
  const fill = (s: string) => once(s).replace(/\{\{owner\}\}/g, who.owner).replace(/\{\{business\}\}/g, who.business);
  return steps.map((step) => ({
    ...step,
    body: fill(step.body),
    ...(step.subject ? { subject: fill(step.subject) } : {}),
  }));
}

/**
 * The template a follow-up's name points to, when it points to one.
 *
 * The judgement names follow-ups in the owner's words — "New Lead Follow-Up
 * (Text)", "Post-Issue Check-In", "No-Show Recovery" — and those names say
 * what they are for. Matched in code so the tested wording is used even when
 * the Builder decides to write its own: seen in production, it wrote four
 * sequences by hand "because the requested step counts exceed template
 * defaults", every step was refused, and the plan took 42 s.
 */
const BY_NAME: [RegExp, string][] = [
  [/no[\s-]?show|missed (appointment|meeting)/i, 'no_show'],
  [/thinking|think it over|undecided|quoted|quote follow/i, 'thinking_it_over'],
  [/referr|warm/i, 'warm_referral'],
  [/recruit|onboard|licens/i, 'recruit_onboarding'],
  [/birthday/i, 'birthday'],
  [/annual|anniversary|review/i, 'annual_review'],
  [/\bbpm\b|presentation|seminar|workshop|event|guest|meeting attendee/i, 'event_guest'],
  [/new client|post[\s-]?issue|issued|welcome|check[\s-]?in|policy delivered|retention|lapse/i, 'new_client'],
  [/new lead|lead follow|speed to lead|cold lead|bought lead|internet lead|facebook|web lead|follow[\s-]?up/i, 'new_lead'],
];

export function templateFor(name: string, channel: 'sms' | 'email'): string | null {
  for (const [pattern, id] of BY_NAME) {
    if (pattern.test(name) && templateById(id)?.[channel]) return id;
  }
  return null;
}
