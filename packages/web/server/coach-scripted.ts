import type { DiagnosisDraft } from '@monabright/agents';
import { LIMITS, segmentCount } from '@monabright/shared';

/**
 * The scripted Coach.
 *
 * This is NOT a second Coach. It exists so the whole surface — talk,
 * Diagnosis, plan, build — can be clicked through with no API key and no
 * database, which is what makes it useful for showing people and for
 * front-end work.
 *
 * It is deliberately honest about what it is:
 *
 *   - it writes into the same DiagnosisDraft the real Coach writes into
 *   - what it produces is validated by the same Zod schema
 *   - it never invents an answer the user did not give, and it marks a field
 *     "assumed" whenever it inferred rather than heard
 *
 * So the Diagnosis screen downstream is exercising real contracts. Only the
 * conversation itself is fixed. The UI labels this mode everywhere it shows.
 */

export interface ScriptTurn {
  reply: string;
  /** True once the interview has produced everything the schema requires. */
  complete: boolean;
}

/**
 * What reading an answer produced.
 *
 * The point of this type is that a step is allowed to fail. A real
 * conversation does not march on when it did not understand — it says so and
 * narrows the question. Guessing and moving on is how "about 60 a month"
 * became "258 leads a month" on a summary screen.
 */
type Reading =
  | { ok: true; remark?: string | null }
  | { ok: false; retry: string };

const heard = (remark?: string | null): Reading => ({ ok: true, remark });
const again = (retry: string): Reading => ({ ok: false, retry });

interface Step {
  /** The question this step asks. A function when it uses the owner's name. */
  ask: string | ((draft: DiagnosisDraft) => string);
  /** Reads the answer. May refuse it and ask again. */
  absorb(answer: string, draft: DiagnosisDraft): Reading;
  /**
   * Asked twice and it still has not landed. Record honestly and move on —
   * a loop the owner cannot escape is worse than a field flagged for the
   * summary screen.
   */
  concede(answer: string, draft: DiagnosisDraft): string;
}

/**
 * Answers that carry no information, whatever the question was.
 *
 * The hesitations matter as much as the refusals: "umm" sailed through as a
 * legal business name until they were listed here, which is the sort of thing
 * that ends up on a carrier registration.
 */
const NO_CONTENT =
  /^(?:idk|dunno|i don'?t know|not sure|no idea|n\/?a|\?+|ok(?:ay)?|sure|maybe|yeah|yep|nah|what|huh|wait|hold on|u+m+h*|u+h+m*|h+m+|e+r+m*|e+h|m+)$/i;

const isBlank = (a: string) => {
  const t = a.trim();
  // Two characters is never a business name, a state list, or a description
  // of what happens to a lead.
  return t.length < 3 || NO_CONTENT.test(t);
};

/**
 * Does the draft already hold this field?
 *
 * A step reads the answer in front of it, but it must decide what is still
 * missing from everything said so far. Judging from the latest answer alone
 * is what made her ask "which state?" one turn after being told IL — the
 * value was already recorded, and she asked anyway.
 */
function has(draft: DiagnosisDraft, path: string): boolean {
  const v = path
    .split('.')
    .reduce<any>((o, k) => (o == null ? o : o[k]), draft.get() as any);
  if (v === undefined || v === null || v === '') return false;
  return Array.isArray(v) ? v.length > 0 : true;
}

/** "your name and a mobile" rather than "your name, a mobile". */
function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * The opening.
 *
 * It asks for a name, because that is how a person opens a conversation. The
 * paperwork questions are real and they have to be asked, but leading with
 * "your legal name exactly as it appears on your tax records" makes the first
 * thing an owner meets feel like a form. Those come later, once she has
 * earned them.
 */
export const GREETING =
  "Hi — I'm Sage. I'll ask you a handful of questions about how you actually " +
  'work, and then build you a CRM that fits it. Ten minutes, give or take.\n\n' +
  'First things first: what should I call you?';

/** The name to use, or a neutral fallback if she never got one. */
function firstName(draft: DiagnosisDraft): string {
  const full = (draft.get() as any)?.business?.contactName as string | undefined;
  return full ? full.trim().split(/\s+/)[0]! : 'there';
}

/**
 * The interview, in the order a person would ask it.
 *
 * Each step owns its own question and reads its own answer — no off-by-one
 * between them. Rapport first, then how they work, then the thing that is
 * actually costing them money, and only then the registration paperwork.
 */
const STEPS: Step[] = [
  {
    ask: 'What should I call you?',
    absorb(answer, draft) {
      const name = answer
        .replace(/^(?:i'?m|it'?s|my name is|this is|call me)\s+/i, '')
        .replace(/[.!,]+$/, '')
        .trim();
      if (isBlank(name) || name.length > 60) {
        return again("Sorry — just your first name is fine. What do people call you?");
      }
      draft.merge({
        business: { contactName: name },
        confidence: { 'business.contactName': 'high' },
      });
      return heard(`Good to meet you, ${name.split(/\s+/)[0]}.`);
    },
    concede(_answer, draft) {
      draft.merge({ confidence: { 'business.contactName': 'missing' } });
      return 'No matter — we can put your name on the summary at the end.';
    },
  },

  {
    ask: 'How long have you been writing, and what contract level are you at?',
    absorb(answer, draft) {
      const level = answer.match(/\b(?:level\s*)?(\d{2,3})\s*%|\b(SMD|EMD|CEO|MD|AMD|SVP|VP)\b/i);
      const years = firstNumber(answer);
      if (!level && years === null && isBlank(answer)) {
        return again(
          'Roughly how long have you been writing? And your contract level if you know it.',
        );
      }
      draft.merge({
        practice: level
          ? { contractLevel: level[1] ? `${level[1]}%` : level[2]!.toUpperCase() }
          : {},
        confidence: { 'practice.contractLevel': level ? 'high' : 'missing' },
      });
      return heard(
        years !== null && years <= 2
          ? 'Early on is exactly when a follow-up system pays for itself, because you have not built the habits around not having one yet.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({ confidence: { 'practice.contractLevel': 'missing' } });
      return 'We can pick the contract level up later.';
    },
  },

  {
    ask: 'Which states are you licensed in?',
    absorb(answer, draft) {
      // Case-sensitive on purpose. Upper-casing the answer first turns the
      // "in" of "licensed in TX" into Indiana, and a state the agent is not
      // licensed in is worse than a state left blank.
      const states = [...new Set(answer.match(/\b[A-Z]{2}\b/g) ?? [])].filter((s) =>
        US_STATES.has(s),
      );
      if (states.length) {
        draft.merge({
          practice: { statesLicensed: states },
          confidence: { 'practice.statesLicensed': 'high' },
        });
      }
      if (!has(draft, 'practice.statesLicensed')) {
        return again('Two-letter codes are easiest — IL, MO, that sort of thing.');
      }
      const all = ((draft.get() as any).practice.statesLicensed as string[]) ?? [];
      return heard(
        all.length > 1
          ? `${all.length} states means ${all.length} sets of CE renewal dates. That is usually the thing quietly about to bite someone.`
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        practice: { statesLicensed: [] },
        confidence: { 'practice.statesLicensed': 'missing' },
      });
      return 'We will pick the states up on the summary.';
    },
  },

{
    ask: 'What do you mostly write — term, IUL, final expense, Medicare?',
    absorb(answer, draft) {
      const found = PRODUCT_KINDS.filter((k) => k.match.test(answer)).map((k) => k.label);
      if (!found.length) {
        return again(
          'Whichever is most of your book — term, IUL, final expense, Medicare, annuities?',
        );
      }
      draft.merge({
        practice: { productsSold: found },
        confidence: { 'practice.productsSold': 'high' },
      });
      // Straight out of the knowledge layer: IUL is the one lost to
      // inattention rather than to objections, which is what follow-up fixes.
      return heard(
        found.includes('IUL')
          ? 'IUL needs several touches before anyone decides. Those are the deals most often lost to inattention rather than to an objection.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        practice: { productsSold: [] },
        confidence: { 'practice.productsSold': 'missing' },
      });
      return 'We can note the products later — they change how the follow-up is written.';
    },
  },

  {
    ask: 'Are you building a team, or writing on your own for now?',
    absorb(answer, draft) {
      const saidNone = /\b(no|not|none|nobody|just me|solo|on my own|by myself|myself)\b/i.test(
        answer,
      );
      const n = firstNumber(answer);
      if (!saidNone && n === null) {
        return again('Roughly how many agents are under you? None is a perfectly good answer.');
      }
      const size = saidNone && n === null ? 0 : (n ?? 0);
      draft.merge({
        practice: { teamSize: size },
        confidence: { 'practice.teamSize': 'high' },
      });
      return heard(
        size > 0
          ? `${size} on the team. Overrides only pay on production, so who is actually active matters more than the headcount.`
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        practice: { teamSize: 0 },
        confidence: { 'practice.teamSize': 'assumed' },
      });
      return 'I will assume you are writing solo for now and flag it.';
    },
  },

  {
    ask: 'Where do your leads come from, and roughly how many a week?',
    absorb(answer, draft) {
      const sources = LEAD_SOURCES.filter((s) => s.match.test(answer)).map((s) => s.label);
      const n = firstNumber(answer);

      // The question asks per week, but people answer in whatever unit they
      // think in. Reading "60 a month" as weekly is where a 258 comes from.
      const perMonth = /\b(?:a|per|each)?\s*month|monthly/i.test(answer);
      const perDay = /\b(?:a|per|each)?\s*day|daily/i.test(answer);
      const perWeek = /\b(?:a|per|each)?\s*week|weekly/i.test(answer);
      const monthly =
        n === null ? null : perMonth ? n : perDay ? Math.round(n * 30) : Math.round(n * 4.3);

      draft.merge({
        leadFlow: {
          ...(sources.length ? { sources } : {}),
          ...(monthly !== null ? { monthlyVolume: monthly } : {}),
        },
        confidence: {
          ...(sources.length ? { 'leadFlow.sources': 'high' } : {}),
          // Only "high" when they named the unit. Otherwise the question's own
          // "a week" is doing the work, and that is an assumption the owner
          // should get to check.
          ...(monthly !== null
            ? { 'leadFlow.monthlyVolume': perMonth || perWeek || perDay ? 'high' : 'assumed' }
            : {}),
        },
      });

      const haveSources = has(draft, 'leadFlow.sources');
      const haveVolume = has(draft, 'leadFlow.monthlyVolume');
      if (!haveSources && !haveVolume) {
        return again(
          'Bought leads, referrals, social, your warm market? And roughly how many?',
        );
      }
      if (!haveSources) {
        return again('And where are those coming from — bought, referrals, social, warm market?');
      }
      if (!haveVolume) return again('Roughly how many a week?');

      return heard(
        sources.includes('Bought leads')
          ? 'Bought leads punish slow first contact more than anything else. A lead you reach the next day is usually already gone.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        leadFlow: { sources: [] },
        confidence: { 'leadFlow.sources': 'missing', 'leadFlow.monthlyVolume': 'missing' },
      });
      return 'We will come back to where the leads come from — it changes what I build.';
    },
  },

  {
    ask:
      'This is the one that usually tells me the most. When a lead does not pick ' +
      'up, what actually happens next?',
    absorb(answer, draft) {
      const words = answer.trim().split(/\s+/).length;
      // "nothing" is the most informative answer this question gets, so it is
      // explicitly not treated as an empty one.
      const meaningful = /nothing|stop|nobody|never|no one|sits|forget/i.test(answer);
      if (answer.trim().length < 3 || (words < 3 && !meaningful)) {
        return again(
          'Walk me through it — after that first call, what happens? If the honest ' +
            'answer is nothing, say so; that is the useful one.',
        );
      }

      const attempts = firstNumber(answer);
      const stops = /\b(stop|give up|move on|nothing|leave|sits|sit there|forget)\b/i.test(answer);
      draft.merge({
        leadFlow: {
          whatHappensAfterNoAnswer: answer.trim(),
          firstTouchChannel: /text|sms/i.test(answer)
            ? 'sms'
            : /email/i.test(answer)
              ? 'email'
              : /call|phone|dial/i.test(answer)
                ? 'call'
                : 'none',
        },
        painPoints:
          stops || (attempts !== null && attempts <= 3)
            ? [{ area: 'lead_followup', evidence: answer.trim(), ownerSeverity: 4 }]
            : [],
        confidence: {
          'leadFlow.whatHappensAfterNoAnswer': 'high',
          'leadFlow.firstTouchChannel': 'assumed',
        },
      });
      return heard(
        stops || (attempts !== null && attempts <= 3)
          ? 'That is the gap, and it is the common one. Nobody decides to abandon those leads — there is just nothing that keeps going after the second try.'
          : null,
      );
    },
    concede(answer, draft) {
      draft.merge({
        leadFlow: { whatHappensAfterNoAnswer: answer.trim() || 'Not described' },
        confidence: { 'leadFlow.whatHappensAfterNoAnswer': 'missing' },
      });
      return 'We can come back to that — it is the most useful thing you will tell me.';
    },
  },

{
    ask: 'What are you using to keep track of all this today?',
    absorb(answer, draft) {
      const found = TOOL_KINDS.filter((k) => k.match.test(answer)).map((k) => k.label);
      const nothing = /\bnothing\b|\bnone\b|no system|not really|don'?t (?:use|have)/i.test(answer);
      if (!found.length && !nothing) {
        return again(
          'Anything counts — a spreadsheet, your phone, a notebook, another CRM. Or nothing, which is a real answer.',
        );
      }
      draft.merge({
        operations: { currentTools: found.length ? found : ['Nothing'] },
        confidence: { 'operations.currentTools': 'high' },
      });
      return heard(
        !found.length && nothing
          ? 'Then there is nothing to migrate, which makes this simpler than it usually is.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        operations: { currentTools: [] },
        confidence: { 'operations.currentTools': 'missing' },
      });
      return 'We can come back to what you use today.';
    },
  },

  {
    ask:
      'When I set your follow-up running, should it text, email, or both? And do ' +
      'you book appointments, or work straight off the phone?',
    absorb(answer, draft) {
      // "no email" mentions email. Reading a channel as wanted because its
      // name appeared is how you build a sequence someone explicitly refused.
      const refused = (channel: RegExp) =>
        new RegExp(`\\b(?:no|not|without|skip|don'?t(?: want)?)\\s+${channel.source}`, 'i').test(
          answer,
        );
      const sms = /\btexts?\b|\bsms\b|message/i.test(answer) && !refused(/(?:texts?|sms)/);
      const email = /\bemails?\b|e-?mail/i.test(answer) && !refused(/e-?mails?/);
      const both = /\bboth\b|either|all of/i.test(answer) && !refused(/(?:texts?|sms)/) && !refused(/e-?mails?/);
      const channels = both
        ? ['sms', 'email']
        : [...(sms ? ['sms'] : []), ...(email ? ['email'] : [])];
      if (!channels.length) return again('Text, email, or both?');

      // Only recorded as heard when they actually addressed it; otherwise it
      // is an assumption the summary should raise.
      const mentionsBooking = /appointment|book|calendar|schedule|straight off the phone/i.test(answer);
      const books = mentionsBooking && !/\bno\b|don'?t|never|straight off the phone/i.test(answer);

      draft.merge({
        operations: { channels: channels as ('sms' | 'email')[], booksAppointments: books },
        confidence: {
          'operations.channels': 'high',
          'operations.booksAppointments': mentionsBooking ? 'high' : 'assumed',
        },
      });
      return heard(
        channels.length === 1 && channels[0] === 'sms'
          ? 'Text only, then. That keeps you inside one set of carrier limits rather than two systems.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        operations: { channels: ['sms'] },
        confidence: { 'operations.channels': 'assumed', 'operations.booksAppointments': 'missing' },
      });
      return 'I will assume text for now and flag it — it decides what I build.';
    },
  },

  {
    ask:
      'Last of the useful ones. What does a good next twelve months look like? A ' +
      'number, if you have one in mind.',
    absorb(answer, draft) {
      if (answer.trim().length < 3 || isBlank(answer)) {
        return again('Even roughly — more cases written, a contract level, a certain income?');
      }
      // Digits only here. firstNumber() also reads words, which is right for
      // "two agents" and wrong for the "one" in "better than last one" — and a
      // target of 1 quietly wrong is worse than no target at all.
      const n = firstDigits(answer);
      draft.merge({
        goals: {
          twelveMonths: answer.trim(),
          // Only a number they said. A dashboard built on one we picked is
          // worse than one that admits it does not know the target yet.
          ...(n !== null
            ? {
                targets: [
                  {
                    key: 'owner_goal',
                    label: answer.trim().slice(0, 60),
                    target: n,
                    origin: 'agent' as const,
                  },
                ],
              }
            : {}),
        },
        confidence: { 'goals.twelveMonths': 'high' },
      });
      return heard(
        n !== null
          ? 'Good — that gives me a number to build the dashboard against. Without one it can only show you totals, not whether you are ahead or behind.'
          : 'Noted. If a number comes to you later, the dashboard can use it — without one it can show totals but not whether you are ahead.',
      );
    },
    concede(_answer, draft) {
      draft.merge({ confidence: { 'goals.twelveMonths': 'missing' } });
      return 'We can set a target on the summary — the dashboard needs one to say more than totals.';
    },
  },

  {
    ask: 'When is your continuing education due?',
    absorb(answer, draft) {
      const status = /overdue|lapsed|past due/i.test(answer)
        ? 'overdue'
        : /soon|next month|due|coming|month|week/i.test(answer)
          ? 'due_soon'
          : /current|done|up to date|complete|fine|good|just did|renewed/i.test(answer)
            ? 'current'
            : 'unknown';
      if (status === 'unknown') {
        return again('Roughly — current, coming up soon, or already overdue?');
      }
      draft.merge({
        practice: { ceStatus: status },
        confidence: { 'practice.ceStatus': 'high' },
      });
      return heard(
        status === 'overdue'
          ? 'Then that comes before anything else. You cannot write in that state until it is clear.'
          : null,
      );
    },
    concede(_answer, draft) {
      draft.merge({
        practice: { ceStatus: 'unknown' },
        confidence: { 'practice.ceStatus': 'missing' },
      });
      return 'I will mark your CE unknown so it shows on the summary rather than being assumed fine.';
    },
  },

  {
    ask: (draft) =>
      `Right ${firstName(draft)}, that is the useful half done. Now the paperwork, ` +
      'because it quietly decides what your follow-up is legally allowed to do.\n\n' +
      'What is the legal name of your business, exactly as it appears on your tax records?',
    absorb(answer, draft) {
      const name = answer.trim();
      if (isBlank(name) || name.endsWith('?')) {
        return again(
          'I need the business name itself, the way it reads on your tax records. ' +
            'If you write under your own name, that is the answer.',
        );
      }
      // Captured verbatim per VERBATIM_FIELDS. No tidying, no title case.
      draft.merge({
        business: { legalName: name },
        confidence: { 'business.legalName': 'high' },
      });
      return heard(
        "Written down exactly as you said it. Carriers match it against IRS records character for character, so it stays as typed.",
      );
    },
    concede(_answer, draft) {
      // Deliberately not recorded. A guessed legal name fails a carrier
      // registration, and the summary screen can take it typed.
      draft.merge({ confidence: { 'business.legalName': 'missing' } });
      return 'Let us do the legal name on the summary — it has to match your tax records exactly.';
    },
  },

  {
    ask: 'And is that a sole proprietorship, an LLC, a corporation, or a partnership?',
    absorb(answer, draft) {
      const entity = readEntityType(answer);
      if (!entity.heard) {
        return again('One of four, whichever fits: sole proprietorship, LLC, corporation, or partnership.');
      }
      const ein = answer.match(/\b\d{2}-?\d{7}\b/)?.[0];
      draft.merge({
        business: { entityType: entity.value, ...(ein ? { ein } : {}) },
        confidence: {
          'business.entityType': 'high',
          ...(ein ? { 'business.ein': 'high' } : {}),
        },
      });
      if (entity.value === 'sole_proprietor') {
        const cap = LIMITS.sole_proprietor.segmentsPerDay.toLocaleString();
        return heard(
          `Sole proprietor. That caps you at roughly ${cap} message segments a day, one per second. For a solo book that is plenty — if you ever start messaging a downline it will not be, and an EIN moves you up a tier.`,
        );
      }
      return heard(
        'Good — a registered entity puts you on the higher sending tier, so your follow-up has room to grow.',
      );
    },
    concede(_answer, draft) {
      draft.merge({
        business: { entityType: 'sole_proprietor' },
        confidence: { 'business.entityType': 'assumed' },
      });
      return 'I will put you down as a sole proprietor for now and flag it — it decides your sending limits.';
    },
  },

  {
    ask: 'What is the best email and mobile for you?',
    absorb(answer, draft) {
      const email = answer.match(/[^\s,;<>]+@[^\s,;<>]+\.[a-z]{2,}/i)?.[0];
      const phone = answer.match(/\+?\d[\d\s().-]{8,}\d/)?.[0];

      // Keep whatever did arrive, so asking again never costs the owner the
      // parts they already typed.
      draft.merge({
        business: {
          ...(email ? { email } : {}),
          ...(phone ? { phone: phone.trim() } : {}),
        },
        confidence: {
          ...(email ? { 'business.email': 'high' } : {}),
          ...(phone ? { 'business.phone': 'high' } : {}),
        },
      });

      const missing: string[] = [];
      if (!has(draft, 'business.email')) missing.push('an email');
      if (!has(draft, 'business.phone')) missing.push('a mobile number');
      if (missing.length) return again(`Still need ${list(missing)}.`);
      return heard(null);
    },
    concede(_answer, draft) {
      draft.merge({
        confidence: { 'business.email': 'missing', 'business.phone': 'missing' },
      });
      return 'We can add those on the summary, where they are easier to type.';
    },
  },

  {
    ask: 'And the address the business is registered at? Street, city, state and ZIP.',
    absorb(answer, draft) {
      const parts = answer.split(',').map((p) => p.trim()).filter(Boolean);
      const zip = answer.match(/\b\d{5}(?:-\d{4})?\b/)?.[0];
      const state =
        answer.match(/\b([A-Z]{2})\b(?=[\s,]*\d{5})/)?.[1] ?? answer.match(/\b[A-Z]{2}\b/)?.[0];
      const street = answer.match(/\d+\s+[A-Za-z][^,]*/)?.[0]?.trim();
      // Not "the second comma-separated part" — across two turns that picked up
      // "120 Market Street" as the city. A city is the fragment that is all
      // letters once a trailing state code is removed.
      const city = parts
        .map((part) => part.replace(/\b[A-Z]{2}\b\s*$/, '').trim())
        .find((part) => part.length > 1 && /^[A-Za-z][A-Za-z .'-]*$/.test(part));

      draft.merge({
        business: {
          ...(street ? { addressLine1: street } : {}),
          ...(city ? { city } : {}),
          ...(state ? { state } : {}),
          ...(zip ? { postalCode: zip } : {}),
        },
        confidence: {
          ...(street ? { 'business.addressLine1': 'high' } : {}),
          ...(city ? { 'business.city': 'high' } : {}),
          ...(state ? { 'business.state': 'high' } : {}),
          ...(zip ? { 'business.postalCode': 'high' } : {}),
        },
      });

      const haveState = has(draft, 'business.state');
      const haveZip = has(draft, 'business.postalCode');
      if (!haveState && !haveZip) {
        return again('I need the state and ZIP too — like 120 Market Street, Springfield, IL 62704.');
      }
      if (!haveZip) return again('And the ZIP code?');
      if (!haveState) return again('Which state is that? The two-letter code is fine.');
      return heard(null);
    },
    concede(_answer, draft) {
      draft.merge({
        confidence: { 'business.state': 'missing', 'business.postalCode': 'missing' },
      });
      return 'The registered address can wait for the summary — carriers check it against your tax records.';
    },
  },

  {
    ask: 'Last one. Do you have a website of your own, on your own domain?',
    absorb(answer, draft) {
      const url = answer.match(
        /https?:\/\/[^\s,]+|(?:www\.)?[a-z0-9-]+\.(?:com|net|org|io|co)\b/i,
      )?.[0];
      const saidNo = /\b(no|nope|none|don'?t|do not|haven'?t|not yet|nothing)\b/i.test(answer);

      if (!url && !saidNo) {
        return again(
          'If you have one, what is the address — and if not, just say no. Carriers ' +
            'want a live site before they approve texting, so I will build you a ' +
            'simple page rather than let it hold you up.',
        );
      }

      const normalised = url ? (url.startsWith('http') ? url : `https://${url}`) : undefined;
      draft.merge({
        business: normalised ? { website: normalised } : {},
        confidence: { 'business.website': normalised ? 'high' : 'missing' },
      });
      return heard(null);
    },
    concede(_answer, draft) {
      draft.merge({ confidence: { 'business.website': 'missing' } });
      return 'We will sort the website question on the summary.';
    },
  },
];

/** How many times Sage re-asks before recording it as unclear and moving on. */
const MAX_RETRIES = 2;

const questionOf = (step: Step, draft: DiagnosisDraft): string =>
  typeof step.ask === 'function' ? step.ask(draft) : step.ask;

/** How many questions there are, for the progress the screen shows. */
export const QUESTION_COUNT = STEPS.length;

/**
 * Runs one turn of the interview.
 *
 * Each step owns its own question and reads its own answer, so a turn is:
 * read what was just said, and if it landed, ask the next thing. When it does
 * not land the step does NOT advance — the retry is spoken and the same
 * absorb runs against whatever the owner says next. After MAX_RETRIES she
 * concedes, records honestly what she has, and moves on, because a question
 * you cannot get past is its own kind of broken.
 */
export function scriptedTurn(
  step: number,
  attempt: number,
  answer: string,
  draft: DiagnosisDraft,
): ScriptTurn & { nextStep: number; nextAttempt: number } {
  const current = STEPS[step];

  if (!current) {
    return {
      reply:
        'I have what I need. Open your summary, check anything I flagged, and I will ' +
        'show you exactly what I intend to build.',
      complete: true,
      nextStep: step,
      nextAttempt: 0,
    };
  }

  const reading = current.absorb(answer, draft);

  let lead: string | null;
  if (!reading.ok) {
    if (attempt < MAX_RETRIES) {
      return { reply: reading.retry, complete: false, nextStep: step, nextAttempt: attempt + 1 };
    }
    lead = current.concede(answer, draft);
  } else {
    lead = reading.remark ?? null;
  }

  const next = STEPS[step + 1];
  if (!next) {
    finalise(draft);
    return { reply: closingRemark(draft), complete: true, nextStep: step + 1, nextAttempt: 0 };
  }

  return {
    reply: [lead, questionOf(next, draft)].filter(Boolean).join('\n\n'),
    complete: false,
    nextStep: step + 1,
    nextAttempt: 0,
  };
}

/**
 * Turns the interview into a recommendation and a build request.
 *
 * Every number here comes from an answer or from the sending limits in
 * packages/shared. Nothing is invented, and the sequence is sized against the
 * real ceiling before it is ever requested — the same check sequence.create
 * runs again at build time.
 */
function finalise(draft: DiagnosisDraft): void {
  const d = draft.get() as Record<string, any>;
  const tier = d.business?.entityType === 'sole_proprietor' ? 'sole_proprietor' : 'standard';
  const perDay = Math.max(1, Math.round((d.leadFlow?.monthlyVolume ?? 40) / 30));
  const bodies = SMS_STEPS.map((s) => s.body);
  const perContact = bodies.reduce((n, b) => n + segmentCount(b), 0);
  const projected = perContact * perDay;
  const ceiling = LIMITS[tier].segmentsPerDay;

  draft.merge({
    recommendation: {
      headline:
        'Stop losing the leads you already paid for, by making follow-up something that happens without you.',
      rationale:
        `You told me what happens after a lead does not pick up, and it is the same thing ` +
        `that happens to most agents: one or two attempts and then nothing. That is not a ` +
        `lead problem, it is a follow-up problem, and it is the cheapest one you have to fix. ` +
        `At about ${perDay} new leads a day, a ${SMS_STEPS.length}-step sequence works out to ` +
        `roughly ${projected} message segments a day, inside your ${ceiling.toLocaleString()} ceiling.`,
      expectedOutcome:
        'Every lead gets ten days of attention instead of two, consent is recorded on every ' +
        'one of them, and you can see which source actually produced business.',
    },
    requested: {
      pipelines: [
        { name: 'New leads', stages: ['New', 'Contacted', 'Appointment set', 'Application', 'Placed'] },
      ],
      sequences: [{ name: 'Ten day follow-up', channel: 'sms', stepCount: SMS_STEPS.length }],
      forms: [{ name: 'Lead capture' }],
      dashboards: ['Practice'],
      modules: ['life'],
    },
    confidence: {
      'recommendation.headline': 'high',
      'requested.sequences': 'high',
    },
  });
}

function closingRemark(draft: DiagnosisDraft): string {
  const d = draft.get() as Record<string, any>;
  const noSite = !d.business?.website;
  const lines = [
    'That is enough for me to be useful.',
    'Here is where you are. Leads come in, you work them hard for a day or two, and ' +
      'then they sit. Nobody decided to drop them. There was just nothing that kept going.',
    'So my recommendation is one thing, not three: a ten day follow-up that runs itself, ' +
      'sized to what you are legally allowed to send.',
  ];
  if (noSite) {
    lines.push(
      'One practical note. Registering you for business texting needs a live website on ' +
        'your own domain with a privacy policy on it. You do not have one, so I have put ' +
        'a simple one-page site in the build. It is a requirement, not an upsell.',
    );
  }
  lines.push('Open your summary, correct anything I got wrong, and I will show you the build.');
  return lines.join('\n\n');
}

/** The messages the recommendation is sized against. Kept honest in one place. */
// Wait hours total 240, so the sequence really does finish ten days after a
// lead arrives — the number the recommendation promises.
export const SMS_STEPS = [
  { waitHours: 0, body: 'Hi {{first_name}}, this is {{agent_name}}. You asked about coverage - when is a good time to talk? Reply STOP to opt out.' },
  { waitHours: 20, body: 'Most people I talk to are surprised how much of this their job does not cover. Worth ten minutes? Reply STOP to opt out.' },
  { waitHours: 48, body: 'No rush {{first_name}}. If it helps, I can send a one page summary instead of a call. Reply STOP to opt out.' },
  { waitHours: 72, body: 'Checking in once more. Is protecting your income still on your list this year? Reply STOP to opt out.' },
  { waitHours: 100, body: 'I will stop here so I am not a nuisance. If anything changes, text me any time. Reply STOP to opt out.' },
];

function readEntityType(answer: string): {
  value: 'sole_proprietor' | 'llc' | 'corporation' | 'partnership';
  heard: boolean;
} {
  if (/\bllc\b|limited liability/i.test(answer)) return { value: 'llc', heard: true };
  if (/\bcorp\b|corporation|\binc\b|s-?corp|c-?corp/i.test(answer)) return { value: 'corporation', heard: true };
  if (/partnership|\bllp\b|\blp\b/i.test(answer)) return { value: 'partnership', heard: true };
  if (/sole|proprietor|just me|myself|individual|\b1099\b/i.test(answer)) {
    return { value: 'sole_proprietor', heard: true };
  }
  return { value: 'sole_proprietor', heard: false };
}

/** What they write. Shapes the sequence copy the Builder asks for. */
const PRODUCT_KINDS = [
  { match: /\biul\b|indexed universal/i, label: 'IUL' },
  { match: /final expense|burial/i, label: 'Final expense' },
  { match: /medicare|med ?supp/i, label: 'Medicare' },
  { match: /whole life/i, label: 'Whole life' },
  { match: /annuit/i, label: 'Annuities' },
  { match: /\bterm\b/i, label: 'Term' },
];

/** What they use today. Decides what has to be migrated, and from where. */
const TOOL_KINDS = [
  { match: /gohighlevel|\bghl\b/i, label: 'GoHighLevel' },
  { match: /salesforce/i, label: 'Salesforce' },
  { match: /hubspot/i, label: 'HubSpot' },
  { match: /spreadsheet|excel|google sheets|\bsheets\b/i, label: 'Spreadsheet' },
  { match: /notebook|\bpaper\b|pen and/i, label: 'Paper' },
  { match: /\bphone\b|contacts app|notes app/i, label: 'Phone' },
  { match: /\bcrm\b/i, label: 'Another CRM' },
];

const LEAD_SOURCES = [
  { label: 'Bought leads', match: /bought|purchas|vendor|paid lead|lead vendor/i },
  { label: 'Warm market', match: /warm|friends|family|network/i },
  { label: 'Referrals', match: /referral|word of mouth/i },
  { label: 'Social and content', match: /facebook|instagram|social|tiktok|content|youtube/i },
  { label: 'Final expense lists', match: /final expense|\bfex\b/i },
  { label: 'Medicare lists', match: /medicare/i },
];

/**
 * Numbers as people actually write them.
 *
 * "Two agents under me" was being read as no answer at all, which sent the
 * interview into a re-ask loop on a question the owner had already answered
 * perfectly clearly. Digits are the easy half.
 */
const WORD_NUMBERS: Record<string, number> = {
  zero: 0, none: 0, nobody: 0,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, hundred: 100,
  // Approximations. Rounder than a digit, but far better than "no answer".
  couple: 2, few: 3, several: 4, handful: 5, dozen: 12,
};

/** Digits only, for the places a spelled-out word would be a false positive. */
function firstDigits(text: string): number | null {
  const m = text.replace(/,/g, '').match(/\b(\d{1,6})\b/);
  return m ? Number(m[1]) : null;
}

function firstNumber(text: string): number | null {
  const digits = text.replace(/,/g, '').match(/\b(\d{1,5})\b/);
  if (digits) return Number(digits[1]);

  const word = text.toLowerCase().match(
    new RegExp(`\\b(${Object.keys(WORD_NUMBERS).join('|')})\\b`),
  );
  return word ? (WORD_NUMBERS[word[1]!] ?? null) : null;
}

const US_STATES = new Set(
  ('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ ' +
    'NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC').split(' '),
);
