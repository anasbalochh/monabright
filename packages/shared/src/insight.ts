/**
 * The judgment layer.
 *
 * Every number here is computed in code. The model is handed the finished
 * signals and writes two sentences — it never does arithmetic on an agent's
 * business. An agent who catches the dashboard being wrong about their own
 * numbers once will never trust it again.
 *
 * All pure functions, no I/O, no model calls. Cheap enough to run on every
 * page load; typically a handful of snapshots and a handful of targets.
 */

export interface Snapshot {
  takenAt: Date;
  /** metric key -> value, e.g. { points: 1240, premiumsDue: 8400 } */
  metrics: Record<string, number>;
}

export interface Target {
  key: string;
  label: string;
  target: number;
  deadline?: Date;
  /** 'imo' targets come from the advancement structure, 'agent' from onboarding. */
  origin: 'imo' | 'agent';
}

export type Signal =
  | { kind: 'standing'; key: string; label: string; current: number; target: number; gap: number; pct: number }
  | { kind: 'pace'; key: string; label: string; perWeek: number; weeksToTarget: number | null; weeksToDeadline: number | null; onTrack: boolean }
  | { kind: 'change'; key: string; label: string; from: number; to: number; delta: number }
  | { kind: 'risk'; key: string; label: string; detail: string; amount?: number };

export interface RankedSignal {
  signal: Signal;
  score: number;
  /** Which snapshots this came from, so the UI can link back to the source. */
  sources: Date[];
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** The shortest span between readings that a pace is worked out from. */
const MIN_PACE_WEEKS = 3 / 7;

/** Newest first. */
function sortByRecency(snapshots: Snapshot[]): Snapshot[] {
  return [...snapshots].sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

export function computeSignals(snapshots: Snapshot[], targets: Target[]): Signal[] {
  const sorted = sortByRecency(snapshots);
  const latest = sorted[0];
  if (!latest) return [];
  const previous = sorted[1];
  const signals: Signal[] = [];

  for (const t of targets) {
    const current = latest.metrics[t.key];
    if (current === undefined) continue;

    const gap = t.target - current;
    signals.push({
      kind: 'standing',
      key: t.key,
      label: t.label,
      current,
      target: t.target,
      gap,
      pct: t.target === 0 ? 1 : current / t.target,
    });

    const pace = weeklyPace(sorted, t.key);
    if (pace !== null && gap > 0) {
      const weeksToTarget = pace > 0 ? gap / pace : null;
      const weeksToDeadline = t.deadline
        ? (t.deadline.getTime() - latest.takenAt.getTime()) / WEEK_MS
        : null;
      signals.push({
        kind: 'pace',
        key: t.key,
        label: t.label,
        perWeek: round(pace),
        weeksToTarget: weeksToTarget === null ? null : round(weeksToTarget),
        weeksToDeadline: weeksToDeadline === null ? null : round(weeksToDeadline),
        onTrack:
          weeksToTarget !== null &&
          (weeksToDeadline === null || weeksToTarget <= weeksToDeadline),
      });
    }
  }

  if (previous) {
    for (const [key, to] of Object.entries(latest.metrics)) {
      const from = previous.metrics[key];
      if (from === undefined || from === to) continue;
      signals.push({ kind: 'change', key, label: humanize(key), from, to, delta: to - from });
    }
  }

  return signals;
}

/**
 * Rate of change per week, from the oldest to the newest reading in the
 * trailing window. Simple slope rather than a regression — with four or five
 * weekly readings a regression adds cost and no accuracy an agent would notice.
 */
function weeklyPace(sortedDesc: Snapshot[], key: string, windowWeeks = 4): number | null {
  const withMetric = sortedDesc.filter((s) => s.metrics[key] !== undefined);
  if (withMetric.length < 2) return null;

  const newest = withMetric[0];
  const cutoff = newest.takenAt.getTime() - windowWeeks * WEEK_MS;
  const inWindow = withMetric.filter((s) => s.takenAt.getTime() >= cutoff);
  const oldest = inWindow[inWindow.length - 1] ?? withMetric[withMetric.length - 1];

  const weeks = (newest.takenAt.getTime() - oldest.takenAt.getTime()) / WEEK_MS;
  // Two readings minutes apart are not a pace. Seen on a real dashboard: a
  // correction typed straight after the first reading made a $9,500 change
  // look like millions a week, and the target read "on track". Three days is
  // the least that says anything about a week.
  if (weeks < MIN_PACE_WEEKS) return null;
  return (newest.metrics[key]! - oldest.metrics[key]!) / weeks;
}

/**
 * Rank so one thing comes out on top.
 *
 * urgency x magnitude x reversibility — deliberately simple and readable.
 * A weighting nobody can explain is worse than one that is slightly crude.
 */
export function rank(signals: Signal[], snapshots: Snapshot[]): RankedSignal[] {
  const sources = sortByRecency(snapshots).slice(0, 2).map((s) => s.takenAt);

  return signals
    .map((signal) => ({ signal, score: score(signal), sources }))
    .sort((a, b) => b.score - a.score);
}

function score(s: Signal): number {
  switch (s.kind) {
    case 'risk':
      // Money at risk outranks progress. Something you can still prevent is
      // worth more attention than something already achieved.
      return 100 + Math.min(50, Math.log10(Math.max(1, s.amount ?? 1)) * 10);
    case 'pace':
      return s.onTrack ? 20 : 80;
    case 'change':
      return 40 + Math.min(30, Math.abs(s.delta) / 100);
    case 'standing':
      return s.gap <= 0 ? 10 : 30 + (1 - Math.min(1, s.pct)) * 20;
  }
}

/**
 * Guard against believing a bad extraction run.
 *
 * A parse error that halves an agent's production count must never quietly
 * become their dashboard, so a move beyond the threshold is flagged for review
 * rather than written over the last good reading.
 */
export function flagImplausible(
  latest: Snapshot,
  previous: Snapshot | undefined,
  maxRelativeMove = 0.5,
): string[] {
  if (!previous) return [];
  const flags: string[] = [];
  for (const [key, to] of Object.entries(latest.metrics)) {
    const from = previous.metrics[key];
    if (from === undefined || from === 0) continue;
    if (Math.abs(to - from) / Math.abs(from) > maxRelativeMove) {
      flags.push(`${key} moved from ${from} to ${to} since ${previous.takenAt.toISOString()}`);
    }
  }
  return flags;
}

const round = (n: number) => Math.round(n * 10) / 10;

function humanize(key: string): string {
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();
}
