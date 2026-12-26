import { describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';

/**
 * What the Summary says when a detail is missing or wrong.
 *
 * It printed the validator's own words, "business.state: String must contain
 * exactly 2 character(s)", to somebody setting up a life insurance practice.
 */
async function problems(business: Record<string, unknown>, more: Record<string, unknown> = {}): Promise<string[]> {
  const { id } = (await handle('POST', '/api/sessions', {}))!.body as { id: string };
  const good = {
    legalName: 'Rivera Insurance', entityType: 'llc', addressLine1: '1 Main St', city: 'Austin', state: 'TX',
    postalCode: '78701', contactName: 'Sara Rivera', email: 'sara@example.com', phone: '512-555-0100',
  };
  const diagnosis = {
    version: '1', business: { ...good, ...business }, practice: { teamSize: 0 }, leadFlow: { sources: [] }, operations: {}, goals: {},
    painPoints: [], recommendation: { headline: 'h', rationale: 'r', expectedOutcome: 'e' }, requested: {}, ...more,
  };
  const reply = await handle('POST', `/api/sessions/${id}/diagnosis`, { diagnosis });
  return (reply!.body as { problems?: string[] }).problems ?? [];
}

describe('the problems on the Summary', () => {
  it('are none when the details are right', async () => {
    expect(await problems({})).toEqual([]);
  });

  it('say what to do, field by field', async () => {
    expect(await problems({ legalName: '', state: 'Texas', email: 'sara', website: 'https://not a site' })).toEqual([
      'Enter your legal business name.',
      'Enter the state as two letters, for example TX.',
      'That website address does not look right. Write it like yoursite.com, or leave it empty for now.',
      'Enter your email address, for example name@example.com.',
    ]);
  });

  it('send them back to Sage for what this page cannot change', async () => {
    const said = await problems({}, { requested: { pipelines: [{ name: 'Clients' }] } });
    expect(said).toEqual(['Sage did not catch part of what to build. Go back to her and say it again, or remove it from the summary.']);
  });

  it('never show the name of a field in the code', async () => {
    const said = await problems({ legalName: '', state: '', email: '', entityType: 'x' }, { painPoints: 'x', goals: { targets: 'x' } });
    expect(said.length).toBeGreaterThan(3);
    for (const line of said) expect(line).not.toMatch(/\w\.\w+:|must contain|Invalid|Required|Expected/);
  });
});
