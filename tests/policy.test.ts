import { beforeEach, describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';
import { REQUIRED_SMS_CLAUSES, missingSmsClauses } from '../packages/shared/src/messaging.js';

/**
 * The Privacy Policy and Terms a build publishes.
 *
 * `consent.enable` has always previewed as "publish your Privacy Policy and
 * Terms pages with the SMS wording carriers require". These tests are what make
 * that sentence true rather than aspirational.
 *
 * The stake is concrete: A2P 10DLC registration asks for a reachable policy
 * URL, and the carrier reviewing the campaign follows the link from the opt-in
 * page to check that the policy agrees with the box. A missing page, or a page
 * missing a clause, is a rejection measured in weeks.
 */

const call = async (method: string, path: string, body?: unknown, headers = {}) => {
  const reply = await handle(method, path, body ?? null, headers);
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

async function buildAndPublish() {
  const started = (await call('POST', '/api/sessions', {})).body as any;
  const answers = [
    'Tunde Adeyemi',
    'six years writing, level 85%',
    'licensed in TX, OK and LA',
    'mostly IUL, some final expense',
    'yes, 4 agents under me',
    'mostly bought leads from a vendor, about 25 a week, plus referrals',
    'I call twice, maybe text once, and then honestly they just sit there',
    'a spreadsheet and my phone',
    'both text and email, and yes I book appointments',
    'write 150 more cases',
    'CE is due soon, next month I think',
    'Adeyemi Financial Services',
    'sole proprietor, just me',
    'tunde@adeyemifin.com, 214-555-0138',
    '4820 Preston Rd, Plano, TX 75024',
    'no, I do not have a website',
  ];
  let view = started;
  for (const a of answers) {
    view = (await call('POST', `/api/sessions/${started.id}/turn`, { message: a })).body as any;
  }
  await call('POST', `/api/sessions/${started.id}/diagnosis`, { diagnosis: view.draft });
  await call('POST', `/api/sessions/${started.id}/plan`, {});
  const built = (await call('POST', `/api/sessions/${started.id}/build`, {})).body as any;
  return { formUrl: built.formUrl as string };
}

let formUrl: string;
beforeEach(async () => {
  ({ formUrl } = await buildAndPublish());
});

/**
 * The page as a reader sees it.
 *
 * Tags become spaces and every run of whitespace collapses to one — a sentence
 * that wraps across lines, or that has <strong> in the middle of it, is still
 * the same sentence to the carrier reviewing it.
 */
const text = (reply: { text?: string }) =>
  String(reply.text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('the build publishes the pages a carrier asks for', () => {
  it('serves a Privacy Policy on the form’s own key', async () => {
    const page = await call('GET', `${formUrl}/privacy`);
    expect(page.status).toBe(200);
    expect(page.headers?.['content-type']).toContain('text/html');
    expect(page.text).toContain('Privacy Policy');
  });

  it('serves Terms of Service on the same key', async () => {
    const page = await call('GET', `${formUrl}/terms`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Terms of Service');
  });

  it('links both from the opt-in page, because that is the path a reviewer walks', async () => {
    const form = await call('GET', formUrl);
    expect(form.text).toContain(`${formUrl}/privacy`);
    expect(form.text).toContain(`${formUrl}/terms`);
  });

  it('links each page to the other, so neither is a dead end', async () => {
    const privacy = await call('GET', `${formUrl}/privacy`);
    const terms = await call('GET', `${formUrl}/terms`);
    expect(privacy.text).toContain(`${formUrl}/terms`);
    expect(terms.text).toContain(`${formUrl}/privacy`);
  });

  it('404s a key that was never published, as a page rather than JSON', async () => {
    const page = await call('GET', '/f/deadbeef/privacy');
    expect(page.status).toBe(404);
    expect(page.headers?.['content-type']).toContain('text/html');
  });

  it('refuses a page name that is not one of the two', async () => {
    const reply = await handle('GET', `${formUrl}/refunds`, null, {});
    expect(reply).toBeNull();
  });
});

describe('what the pages have to say', () => {
  it('carries every required clause on the Privacy Policy', async () => {
    const page = await call('GET', `${formUrl}/privacy`);
    expect(missingSmsClauses(text(page))).toEqual([]);
  });

  it('carries every required clause on the Terms', async () => {
    const page = await call('GET', `${formUrl}/terms`);
    expect(missingSmsClauses(text(page))).toEqual([]);
  });

  it('checks a real list, not an empty one', () => {
    // Guards the test above: if the clause list were ever emptied, every page
    // would "pass" while carrying nothing.
    expect(REQUIRED_SMS_CLAUSES.length).toBeGreaterThanOrEqual(5);
    expect(missingSmsClauses('')).toHaveLength(REQUIRED_SMS_CLAUSES.length);
  });

  it('says the mobile number and consent are never sold or shared', async () => {
    // The specific sentence carriers look for. Generic "we value your privacy"
    // does not satisfy it.
    const page = text(await call('GET', `${formUrl}/privacy`));
    expect(page).toMatch(/mobile number and SMS consent will never be shared or sold/i);
  });

  it('says consent is not a condition of purchase', async () => {
    const page = text(await call('GET', `${formUrl}/privacy`));
    expect(page).toMatch(/never a condition of buying/i);
  });

  it('names the business the owner confirmed, not one a model invented', async () => {
    const page = await call('GET', `${formUrl}/privacy`);
    expect(page.text).toContain('Adeyemi Financial Services');
  });

  it('publishes the owner’s own contact details, not a placeholder', async () => {
    const page = await call('GET', `${formUrl}/terms`);
    expect(page.text).toContain('tunde@adeyemifin.com');
  });

  it('quotes the same consent wording the form shows', async () => {
    const form = await call('GET', formUrl);
    const privacy = await call('GET', `${formUrl}/privacy`);
    // The sentence a reviewer compares across the two pages.
    expect(text(form)).toMatch(/Reply STOP to opt out/i);
    expect(text(privacy)).toMatch(/Reply STOP/i);
  });
});

describe('the publish gate that stops a bad page going out', () => {
  it('names which clauses are missing rather than counting them', () => {
    const missing = missingSmsClauses('We will text you sometimes.');
    expect(missing).toContain('STOP to opt out');
    expect(missing).toContain('message and data rates');
  });

  it('accepts wording that carries all of them', () => {
    expect(
      missingSmsClauses(
        'Message frequency varies. Message and data rates may apply. Reply STOP to opt out, ' +
          'HELP for help. Your information will never be shared or sold.',
      ),
    ).toEqual([]);
  });
});
