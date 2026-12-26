import type { Board, TextingStatus } from '../api.js';
import { textingSentence } from '../texting-words.js';

/**
 * What is left before the CRM does its whole job, in order.
 *
 * A new agent landed on an overview of empty tiles with nothing saying what
 * came next. Every line here is read from what is really set up, so a step
 * ticks itself and nobody can tick one that is not done.
 */
export interface SetupStep {
  key: 'built' | 'followup' | 'lead' | 'texting';
  title: string;
  detail: string;
  done: boolean;
  /** Not done, and somebody else's turn: the agent can only wait. */
  waiting?: boolean;
  /** Where the agent does it, and what the button says. */
  go?: { to: 'sage' | 'add' | 'texting' | 'schedule'; label: string };
}

/** Texting is with Monabright AI or the carriers, not with the agent. */
const WITH_OTHERS: TextingStatus['state'][] = ['in_approval', 'queued', 'waiting', 'suspended'];

export function setupSteps(board: Board, texting: TextingStatus): SetupStep[] {
  const starts = board.starts ?? [];
  const running = starts.filter((s) => !board.paused?.includes(s));
  const quoted = (names: string[]) => names.map((s) => `“${s}”`).join(' and ');
  const leads = board.leads.filter((l) => !l.sample).length;
  const live = texting.state === 'live';
  const waiting = WITH_OTHERS.includes(texting.state);
  return [
    { key: 'built', title: 'Your CRM is built', detail: `“${board.pipeline}”, with ${board.stages.length} stages.`, done: true },
    running.length
      ? {
          key: 'followup',
          title: 'New leads are followed up',
          detail: `${quoted(running)} ${running.length === 1 ? 'starts by itself' : 'start by themselves'} when a lead arrives.`,
          done: true,
        }
      : starts.length
        ? {
            key: 'followup',
            title: 'Your new lead follow-up is paused',
            detail: `Nothing is sent to a new lead until you resume ${quoted(starts)}.`,
            done: false,
            go: { to: 'schedule', label: 'Open Automations' },
          }
        : {
            key: 'followup',
            title: 'Follow up new leads',
            detail: 'Nothing is sent to a new lead yet. Sage can build a follow-up with you.',
            done: false,
            go: { to: 'sage', label: 'Talk to Sage' },
          },
    leads
      ? { key: 'lead', title: 'Your first lead is in', detail: `${leads} on file.`, done: true }
      : {
          key: 'lead',
          title: 'Add your first lead',
          detail: 'Type somebody in, or share your lead form and they arrive by themselves.',
          done: false,
          go: { to: 'add', label: 'Add a lead' },
        },
    {
      key: 'texting',
      title: live ? 'Text messages are on' : 'Turn on text messages',
      detail:
        texting.state === 'not_set_up'
          ? 'US phone carriers only deliver texts from businesses they know. Until yours is registered, follow-ups go by email to people who agreed to email.'
          : texting.state === 'ready' && !texting.detail
            ? 'Your details are complete. Check them over and send your registration for approval.'
            : textingSentence(texting),
      done: live,
      ...(live ? {} : { waiting, go: { to: 'texting' as const, label: waiting ? 'See where it is' : 'Open registration' } }),
    },
  ];
}
