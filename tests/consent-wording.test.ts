import { describe, expect, it } from 'vitest';
import { formHtml } from '../packages/web/server/capture.js';
import { renderPublishedPolicy } from '../packages/web/server/policy.js';
import { compliantConsent } from '../packages/shared/src/index.js';

/**
 * Each consent box carries its own wording.
 *
 * The form has two boxes, coverage and offers, and the lead's own
 * appointments and application, but showed only the marketing paragraph,
 * under both. A carrier reviewing a campaign checks that each box says what it
 * covers, and that the Privacy Policy says the same thing.
 */
const wording = compliantConsent('Monabright Financial Agency LLC');
const published = {
  key: 'abc12345',
  name: 'Contact us',
  fields: [{ key: 'first_name', label: 'First name', required: true }],
  consentText: wording.marketingText,
  transactionalText: wording.transactionalText,
  business: { legalName: 'Monabright Financial Agency LLC', email: 'a@b.co', phone: '555', state: 'AR' },
};
const decode = (html: string) => html.replace(/&#39;/g, "'").replace(/&amp;/g, '&');

describe('the lead form', () => {
  const html = decode(
    formHtml({ ...published, owner: published.business.legalName }),
  );

  it('shows the marketing wording with the marketing box, and the other wording with the other box', () => {
    const marketingBox = html.indexOf('name="consent_marketing"');
    const otherBox = html.indexOf('name="consent_transactional"');
    const marketingText = html.indexOf(wording.marketingText);
    const otherText = html.indexOf(wording.transactionalText);
    expect(marketingBox).toBeGreaterThan(-1);
    expect(marketingText).toBeGreaterThan(marketingBox);
    expect(marketingText).toBeLessThan(otherBox);
    expect(otherText).toBeGreaterThan(otherBox);
  });

  it('neither box is ticked or required', () => {
    const boxes = html.match(/<input type="checkbox"[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(box).not.toMatch(/checked|required/);
    }
  });
});

describe('the Privacy Policy repeats both wordings', () => {
  it('word for word, so the form and the policy cannot disagree', () => {
    const page = decode(renderPublishedPolicy(published, 'privacy'));
    expect(page).toContain(wording.marketingText);
    expect(page).toContain(wording.transactionalText);
  });
});
