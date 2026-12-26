import type { ConsentRecord } from './api.js';

/**
 * The channels someone may be reached on, by their latest answer to each kind.
 *
 * The record is append-only, so a yes from March stays in it after a no in
 * June. The send gate reads the latest; a list that read any yes said "Text ✓"
 * about someone who had since said no.
 */
export function grantedChannels(records: ConsentRecord[]): Set<ConsentRecord['channel']> {
  const latest = new Map<string, ConsentRecord>();
  for (const r of records) {
    const key = `${r.channel}:${r.kind}`;
    const seen = latest.get(key);
    if (!seen || r.at >= seen.at) latest.set(key, r);
  }
  return new Set([...latest.values()].filter((r) => r.granted).map((r) => r.channel));
}
