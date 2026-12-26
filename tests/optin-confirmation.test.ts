import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import {
  confirmOptIns,
  optInConfirmation,
  owedConfirmations,
  type AttemptRow,
  type ConsentRow,
} from '../packages/messaging/src/optin.js';
import { missingSmsClauses, type OutboundMessage, type SendResult } from '../packages/shared/src/index.js';

/**
 * A person who agrees to texts is told so, once.
 *
 * Carriers expect a confirmation naming the sender, the frequency, that rates
 * may apply, and how to get help or stop, and the campaign registration asks
 * for its wording. Nothing sent one: a lead heard nothing until the first
 * follow-up, which says none of that.
 */
const NOW = new Date('2026-11-21T15:00:00Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
const grant = (contact: string, kind: ConsentRow['kind'], minutesAgo = 5, granted = true): ConsentRow => ({
  contact_id: contact,
  kind,
  granted,
  created_at: at(minutesAgo),
});
const attempt = (contact: string, status: string, minutesAgo: number, reason: string | null = null): AttemptRow => ({
  contact_id: contact,
  status,
  refused_reason: reason,
  created_at: at(minutesAgo),
});

describe('the confirmation text', () => {
  it('names the business and carries every clause carriers ask for', () => {
    const text = optInConfirmation('Monabright Financial Agency LLC');
    expect(text.startsWith('Monabright Financial Agency LLC:')).toBe(true);
    expect(text).toMatch(/STOP/);
    expect(text).toMatch(/HELP/);
    expect(text).toMatch(/frequency varies/i);
    expect(text).toMatch(/Msg & data rates/);
  });
});

describe('who is owed one', () => {
  it('someone who agreed and has not been confirmed', () => {
    expect(owedConfirmations([grant('a', 'marketing')], [], NOW)).toEqual([{ contactId: 'a', kind: 'marketing' }]);
  });

  it('under the transactional consent when they gave it, since it is about their own enquiry', () => {
    expect(owedConfirmations([grant('a', 'marketing'), grant('a', 'transactional')], [], NOW)).toEqual([
      { contactId: 'a', kind: 'transactional' },
    ]);
  });

  it('nobody who ticked nothing, or later withdrew', () => {
    const consents = [
      grant('none', 'marketing', 5, false),
      grant('withdrew', 'marketing', 30),
      grant('withdrew', 'marketing', 10, false),
    ];
    expect(owedConfirmations(consents, [], NOW)).toEqual([]);
  });

  it('once: not after it went', () => {
    expect(owedConfirmations([grant('a', 'marketing')], [attempt('a', 'sent', 120)], NOW)).toEqual([]);
    expect(owedConfirmations([grant('a', 'marketing')], [attempt('a', 'simulated', 120)], NOW)).toEqual([]);
  });

  it('never after a STOP', () => {
    expect(
      owedConfirmations([grant('a', 'marketing')], [attempt('a', 'refused', 300, 'opted_out')], NOW),
    ).toEqual([]);
  });

  it('held by quiet hours or a pending campaign: again after an hour, not every minute', () => {
    const consents = [grant('a', 'marketing', 200)];
    expect(owedConfirmations(consents, [attempt('a', 'refused', 20, 'quiet_hours')], NOW)).toEqual([]);
    expect(owedConfirmations(consents, [attempt('a', 'refused', 61, 'quiet_hours')], NOW)).toEqual([
      { contactId: 'a', kind: 'marketing' },
    ]);
  });
});

/** A query builder that answers every chained call with the rows given. */
function rowsFor(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const m of ['eq', 'gte', 'order', 'limit', 'in']) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown) => void) => resolve({ data: rows, error: null });
  return chain;
}

describe('sending them', () => {
  it('through the send gate, to the contact, once per person', async () => {
    const db = {
      orgId: '11111111-1111-4111-8111-111111111111',
      scoped: (table: string) => rowsFor(table === 'consents' ? [grant('c1', 'transactional')] : []),
      async selectOne(table: string) {
        return table === 'orgs' ? { legal_name: 'Monabright Financial Agency LLC' } : { phone: '+15551234567' };
      },
    } as unknown as OrgDb;
    const sent: OutboundMessage[] = [];
    const send = async (_deps: unknown, msg: OutboundMessage): Promise<SendResult> => {
      sent.push(msg);
      return { status: 'simulated', providerId: 'x' };
    };

    const count = await confirmOptIns(db, { provider: {} as never, now: () => NOW, send });

    expect(count).toBe(1);
    expect(sent[0]).toMatchObject({
      contactId: 'c1',
      to: '+15551234567',
      kind: 'transactional',
      idempotencyKey: 'optin:c1',
      body: optInConfirmation('Monabright Financial Agency LLC'),
    });
    expect(missingSmsClauses(sent[0]!.body).filter((c) => c !== 'data not sold or shared')).toEqual([]);
  });
});
