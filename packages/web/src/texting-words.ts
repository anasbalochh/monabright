import type { TextingStatus } from './api.js';

/** The texting registration, in a word. */
export const TEXTING_LABEL: Record<TextingStatus['state'], string> = {
  not_set_up: 'Not set up yet',
  needs_details: 'Needs a few details',
  on_hold: 'On hold',
  ready: 'Ready to send',
  in_approval: 'With Monabright AI',
  queued: 'Approved, going to the carriers',
  waiting: 'In carrier review',
  confirm_phone: 'Reply YES on your phone',
  rejected: 'Needs changes',
  suspended: 'Paused',
  live: 'On',
};

/** And in a sentence the agent can act on, or at least understand. */
export function textingSentence(t: TextingStatus): string {
  switch (t.state) {
    case 'live':
      return t.testMode
        ? 'Approved. Texts are recorded but not sent until the carrier connection is switched on.'
        : 'Your follow-up texts are going out.';
    case 'waiting':
      if (repliesYes(t) && !t.phoneConfirmed) {
        return `The carriers are checking your details. Next, a text from +1 (915) 278-2000 comes to ${t.mobile ?? 'your cell'}: reply YES to it within 24 hours.`;
      }
      return 'The carriers are reviewing your business. It usually takes a few days to a week, sometimes longer. There is nothing for you to do.';
    case 'confirm_phone':
      return `A text from +1 (915) 278-2000 went to ${t.mobile ?? 'your cell'}. Reply YES to it within 24 hours, and the review carries on from there.`;
    case 'rejected':
      return 'The carriers did not accept the registration as it was. Correct what they say below and send it again.';
    case 'on_hold':
      return 'Your details are in. The registration is waiting on something in your CRM.';
    case 'ready':
      if (t.detail) return 'Monabright AI asked for a change before it goes to the carriers. Correct it, then send it again.';
      return 'That is everything. Check it once more: the carriers compare it with your tax records, letter by letter.';
    case 'in_approval':
      return 'Monabright AI is checking your details before they go to the carriers. If you change something now, they check it again.';
    case 'queued':
      return 'Monabright AI approved your details. They go to the carriers next.';
    case 'needs_details':
      return t.fields.length
        ? `${stillNeeded(t.fields.map((f) => f.label))} Give them in any order, and skip what you do not have yet.`
        : 'One of your details was not accepted. Correct it and send it again.';
    case 'suspended':
      return 'Monabright AI has paused texting on your account. Your CRM and emails keep working.';
    default:
      return 'US phone carriers only deliver texts from businesses they know. This registers yours, under your own name, with your own website and your own number. I ask for your details one at a time, write the campaign for you, and Monabright AI looks it all over before it goes to the carriers.';
  }
}

/** Which details are missing, named when there are only a few. */
export function stillNeeded(labels: string[]): string {
  if (labels.length === 1) return `One detail is still needed: ${labels[0]}.`;
  if (labels.length <= 3) return `${labels.length} details are still needed: ${labels.join(', ')}.`;
  return `${labels.length} details about your business are still needed.`;
}

/** With no EIN, the carriers confirm the business by texting its owner. */
function repliesYes(t: TextingStatus): boolean {
  const given = (key: string) => t.details.find((d) => d.key === key)?.value;
  return given('entityType') === 'Sole proprietor' && !given('ein');
}

/** The road from here to texts going out, and how far along it is. */
export function textingSteps(t: TextingStatus): { label: string; state: 'done' | 'now' | 'next' }[] {
  const noEin = repliesYes(t);
  const steps = [
    'You give your business details',
    'Monabright AI checks and approves them',
    ...(noEin ? ['You reply YES to a text on your cell'] : []),
    'The carriers review your business',
    'Your follow-ups go out as texts',
  ];
  const review = steps.length - 2;
  const at: Record<TextingStatus['state'], number> = {
    not_set_up: 0,
    needs_details: 0,
    on_hold: 0,
    ready: 0,
    in_approval: 1,
    queued: 2,
    confirm_phone: 2,
    waiting: noEin && !t.phoneConfirmed ? 2 : review,
    rejected: 0,
    suspended: steps.length - 1,
    live: steps.length,
  };
  return steps.map((label, i) => ({
    label,
    state: i < at[t.state] ? 'done' : i === at[t.state] ? 'now' : 'next',
  }));
}
