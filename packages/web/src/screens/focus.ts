import type { Board, DashboardView, TeamMember } from '../api.js';

/**
 * What to focus on, in order.
 *
 * The brief asks the dashboard for four things: where you stand against the
 * target, what changed, the risks, and what to focus on. The first three are
 * signals computed on the server; this puts them beside the roster and the
 * board and says which ones need the owner today. Pure, so it is tested
 * without a browser, and it counts — it never guesses.
 */
export type FocusTone = 'risk' | 'warn' | 'info' | 'good';

export interface FocusItem {
  tone: FocusTone;
  title: string;
  detail: string;
  /** Where the owner goes to act on it. */
  go?: 'board' | 'table' | 'team' | 'record' | 'target';
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ORDER: Record<FocusTone, number> = { risk: 0, warn: 1, info: 2, good: 3 };

export function focusList(
  view: DashboardView | null,
  board: Board | null,
  members: TeamMember[] | null,
  now = Date.now(),
): FocusItem[] {
  const items: FocusItem[] = [];

  for (const m of members ?? []) {
    if (m.status === 'inactive') continue;
    if (m.ceStatus === 'overdue') {
      items.push({
        tone: 'risk',
        title: `${m.name}'s CE is overdue`,
        detail: 'They cannot write business until it is done.',
        go: 'team',
      });
    }
  }

  for (const s of view?.signals ?? []) {
    if (s.kind !== 'pace' || s.onTrack) continue;
    items.push(
      s.weeksToTarget === null
        ? {
            tone: 'risk',
            title: `${s.label} is not moving`,
            detail: 'Nothing has been added towards this target since the last reading.',
            go: 'record',
          }
        : {
            tone: 'risk',
            title: `${s.label} is behind pace`,
            detail:
              `${s.weeksToTarget} weeks at this rate` +
              (s.weeksToDeadline !== null ? `, and the deadline is ${s.weeksToDeadline} weeks away.` : '.'),
            go: 'record',
          },
    );
  }

  for (const m of members ?? []) {
    if (m.status !== 'inactive' && m.ceStatus === 'due_soon') {
      items.push({
        tone: 'warn',
        title: `${m.name}'s CE is due soon`,
        detail: m.ceDueOn ? `Due ${plainDate(m.ceDueOn)}.` : 'Due within sixty days.',
        go: 'team',
      });
    }
  }

  const exposed = (members ?? []).filter((m) => m.chargebackExposureUsd > 0);
  if (exposed.length) {
    const total = exposed.reduce((t, m) => t + m.chargebackExposureUsd, 0);
    const top = [...exposed].sort((a, b) => b.chargebackExposureUsd - a.chargebackExposureUsd)[0]!;
    items.push({
      tone: 'warn',
      title: `$${total.toLocaleString('en-US')} of chargeback exposure`,
      detail:
        exposed.length === 1
          ? `All of it with ${top.name}. Check their policies are paying.`
          : `${top.name} carries the most ($${top.chargebackExposureUsd.toLocaleString('en-US')}).`,
      go: 'team',
    });
  }

  if (board && board.stages.length) {
    const first = board.stages[0]!;
    const waiting = board.leads.filter((l) => !l.sample && l.stage === first && now - l.createdAt > 2 * DAY_MS);
    if (waiting.length) {
      items.push({
        tone: 'warn',
        title: `${waiting.length} ${waiting.length === 1 ? 'lead has' : 'leads have'} waited over two days`,
        detail: `Still in “${first}”. A call today is worth more than one next week.`,
        go: 'board',
      });
    }
    const unreachable = board.leads.filter(
      (l) => !l.sample && l.consents !== undefined && !l.consents.some((c) => c.granted),
    );
    if (unreachable.length) {
      items.push({
        tone: 'info',
        title: `${unreachable.length} ${unreachable.length === 1 ? 'lead' : 'leads'} can only be called`,
        detail: 'No text or email consent yet, so follow-up cannot reach them. Call, or send your form.',
        go: 'table',
      });
    }
  }

  if (view) {
    if (!view.targets.length) {
      items.push({
        tone: 'info',
        title: 'Set a target',
        detail: 'Without one there is nothing to measure your pace against.',
        go: 'target',
      });
    }
    if (view.snapshotCount === 0) {
      items.push({
        tone: 'info',
        title: "Record today's numbers",
        detail: 'The dashboard starts measuring from your first reading.',
        go: 'record',
      });
    } else if (view.snapshotCount === 1) {
      items.push({
        tone: 'info',
        title: 'One more reading for your pace',
        detail: 'Record again next week and it can tell you whether you are on track.',
        go: 'record',
      });
    }
    for (const s of view.signals) {
      if (s.kind === 'standing' && s.gap <= 0) {
        items.push({ tone: 'good', title: `${s.label}: target reached`, detail: `${s.current.toLocaleString('en-US')} against ${s.target.toLocaleString('en-US')}.` });
      }
      if (s.kind === 'pace' && s.onTrack && s.weeksToTarget !== null) {
        items.push({
          tone: 'good',
          title: `${s.label} is on track`,
          detail: `${s.weeksToTarget} weeks at this rate` + (s.weeksToDeadline !== null ? ` — ${s.weeksToDeadline} to the deadline.` : '.'),
        });
      }
    }
  }

  return items.sort((a, b) => ORDER[a.tone] - ORDER[b.tone]);
}

/** Money where the metric is money; a plain count where it is not. */
export function isMoney(key: string): boolean {
  return /premium|revenue|income|commission|usd|dollar|amount|volume|exposure/i.test(key);
}

export function formatValue(key: string, value: number): string {
  if (isMoney(key)) {
    if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
    if (Math.abs(value) >= 10_000) return `$${Math.round(value / 1000)}k`;
    return `$${value.toLocaleString('en-US')}`;
  }
  return value.toLocaleString('en-US');
}

/** "new_leads" → "New leads". */
export function humanKey(key: string): string {
  const words = key.replace(/_/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "3h ago", "2d ago" — how long a lead has been waiting. */
export function ago(at: number, now = Date.now()): string {
  const mins = Math.max(0, Math.round((now - at) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** "2026-10-20" as a person writes it: "Oct 20, 2026". */
function plainDate(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(d);
}
