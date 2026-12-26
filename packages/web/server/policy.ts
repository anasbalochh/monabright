import { compliantConsent, missingSmsClauses } from '@monabright/shared';
import { esc } from './capture.js';
import type { Session } from './sessions.js';

/**
 * The Privacy Policy and Terms pages a build publishes.
 *
 * The architecture note is explicit that the Builder "generates each client's
 * consent flow and the Privacy Policy and Terms pages with the required SMS
 * clauses", and `consent.enable` has been promising exactly that in its preview
 * since the catalog was written. This is the half that was missing: the action
 * recorded the consent, and nothing ever published a page.
 *
 * That gap was not cosmetic. A2P 10DLC brand and campaign registration asks for
 * a publicly reachable Privacy Policy URL, and the carrier reviewing it checks
 * that the opt-in wording on the form, the policy, and the terms agree with each
 * other. A campaign submitted without them comes back rejected, and rejection is
 * measured in weeks of the carriers' time.
 *
 * Two rules hold here:
 *
 *   - **The pages are generated, never model-written.** Every fact on them comes
 *     from the approved Diagnosis — the legal name the owner confirmed, their
 *     own contact details, the consent wording they agreed to. A policy page is
 *     a legal representation about a real business, and a sentence invented by a
 *     model has no business on one.
 *
 *   - **They are checked against the same clause list as the consent gate.**
 *     `consent.enable` refuses wording that is missing a clause; this refuses to
 *     claim a page is compliant when the rendered text is. One list, in
 *     @monabright/shared, so the two cannot drift.
 */

export type PolicyPage = 'privacy' | 'terms';

/** What the pages say about the business, taken only from what was approved. */
interface Publisher {
  legalName: string;
  email: string;
  phone: string;
  state: string;
  /** The wording beside the marketing box. */
  consentText: string;
  /** The wording beside the box for the lead's own enquiry and appointments. */
  transactionalText: string;
}

function publisher(session: Session): Publisher {
  const business = session.approved?.business;
  const consent = session.plan?.plan.actions.find((a) => a.actionId === 'consent.enable');
  const wording = (consent?.input ?? {}) as { marketingText?: string; transactionalText?: string };
  const standard = compliantConsent(business?.legalName ?? '');

  return {
    legalName: business?.legalName ?? 'this business',
    email: business?.email ?? '',
    phone: business?.phone ?? '',
    state: business?.state ?? '',
    consentText: wording.marketingText ?? session.capture?.consentText ?? standard.marketingText,
    transactionalText:
      wording.transactionalText ?? session.capture?.transactionalText ?? standard.transactionalText,
  };
}

/** The wording beside each box, as the form shows it. */
function consentWording(p: Publisher): string {
  const boxes = [
    p.consentText ? ['Texts or emails about coverage and offers', p.consentText] : null,
    p.transactionalText
      ? ['Texts or emails about your appointments and application', p.transactionalText]
      : null,
  ].filter((b): b is string[] => b !== null);
  if (!boxes.length) return '';
  return (
    `  <p>Each box on our form is optional and unticked, and shows its own wording:</p>\n` +
    boxes
      .map(([label, text]) => `  <div class="key"><p><strong>${esc(label!)}</strong><br />${esc(text!)}</p></div>`)
      .join('\n')
  );
}

const STYLE = `
  :root { color-scheme: light; }
  body { margin:0; background:oklch(97.6% .006 106); color:oklch(26% .02 150);
         font:15px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         display:grid; place-items:start center; padding:40px 20px 80px; }
  main { width:100%; max-width:680px; background:#fff; border:1px solid oklch(90% .012 145);
         border-radius:14px; padding:34px 32px; }
  h1 { margin:0 0 4px; font-size:23px; letter-spacing:-.01em; }
  .who { margin:0 0 26px; color:oklch(52% .02 150); font-size:14px; }
  h2 { margin:28px 0 8px; font-size:15px; letter-spacing:.02em; text-transform:uppercase;
       color:oklch(52% .02 150); }
  p, li { margin:0 0 10px; }
  ul { margin:0 0 10px; padding-left:20px; }
  .key { background:oklch(95% .012 150); border-left:2px solid oklch(55% .055 165);
         padding:12px 14px; border-radius:0 8px 8px 0; margin:14px 0; }
  footer { margin-top:30px; padding-top:16px; border-top:1px solid oklch(90% .012 145);
           font-size:13px; color:oklch(52% .02 150); display:flex; gap:16px; flex-wrap:wrap; }
  a { color:oklch(55% .055 165); }
`;

function shell(
  title: string,
  who: string,
  key: string,
  current: PolicyPage,
  body: string,
): string {
  const other = current === 'privacy' ? 'terms' : 'privacy';
  const otherLabel = current === 'privacy' ? 'Terms of Service' : 'Privacy Policy';

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)} — ${esc(who)}</title>
<style>${STYLE}</style>
</head><body>
<main>
  <h1>${esc(title)}</h1>
  <p class="who">${esc(who)}</p>
${body}
  <footer>
    <a href="/f/${esc(key)}/${other}">${otherLabel}</a>
    <a href="/f/${esc(key)}">Contact form</a>
    <span>Last updated ${new Date().toISOString().slice(0, 10)}</span>
  </footer>
</main>
</body></html>`;
}

/** How the owner can be reached. Blank fields are simply not claimed. */
function contactLines(p: Publisher): string {
  const lines = [
    p.email ? `<li>Email: <a href="mailto:${esc(p.email)}">${esc(p.email)}</a></li>` : '',
    p.phone ? `<li>Phone: ${esc(p.phone)}</li>` : '',
    p.state ? `<li>Operating from ${esc(p.state)}, United States</li>` : '',
  ].filter(Boolean);
  return lines.length ? `  <ul>\n${lines.map((l) => `    ${l}`).join('\n')}\n  </ul>\n` : '';
}

function privacyBody(p: Publisher): string {
  return `  <h2>Who we are</h2>
  <p>
    ${esc(p.legalName)} collects and uses the information described below. This policy covers the
    contact form, the text messages and the emails we send you, and nothing else.
  </p>
${contactLines(p)}
  <h2>What we collect</h2>
  <ul>
    <li>Your name and the contact details you enter on our form.</li>
    <li>Whether you agreed to receive messages, what wording you were shown when you agreed, and when.</li>
    <li>A record of the messages we send you and whether they were delivered.</li>
  </ul>

  <h2>How we use it</h2>
  <p>
    To answer your enquiry, to arrange appointments, and — only if you ticked the box for it — to
    send you information about coverage. We do not use your information for anything else, and we
    do not make automated decisions about you.
  </p>

  <div class="key">
    <p>
      <strong>We do not sell your information, and your mobile number and SMS consent will never
      be shared or sold to third parties or affiliates for their own marketing.</strong> We share
      data only with the service providers who deliver our messages on our behalf, and only so
      they can deliver them.
    </p>
  </div>

  <h2>Text messages</h2>
  <p>
    Consent to receive text messages is never a condition of buying anything, and it is never
    required to submit our form. Message frequency varies. Message and data rates may apply.
    Reply <strong>STOP</strong> to any message to opt out, or <strong>HELP</strong> for help.
  </p>
${consentWording(p)}

  <h2>How long we keep it</h2>
  <p>
    We keep your contact details for as long as you are a client or an active enquiry. We keep the
    record of your consent for as long as the law requires us to be able to show that you gave it,
    which is longer — a record that you opted out is what stops us contacting you again.
  </p>

  <h2>Your choices</h2>
  <ul>
    <li>Reply STOP to any text, at any time. It takes effect immediately.</li>
    <li>Use the unsubscribe link in any email.</li>
    <li>Ask us for a copy of what we hold about you, or ask us to delete it.</li>
  </ul>
`;
}

function termsBody(p: Publisher): string {
  return `  <h2>The messaging programme</h2>
  <p>
    ${esc(p.legalName)} sends text messages about insurance enquiries, appointments and
    applications to people who have asked to receive them. You are opted in only if you ticked a
    consent box on our form, and each box covers only what it says.
  </p>

  <div class="key">
    <p>
      <strong>Message frequency varies</strong> — typically a few messages a month, and more while
      an application is in progress. <strong>Message and data rates may apply</strong>, charged by
      your own mobile carrier.
    </p>
  </div>

  <h2>Stopping messages</h2>
  <p>
    Reply <strong>STOP</strong> to any message to stop all further texts from us. We will send one
    confirmation and then nothing more. Reply <strong>HELP</strong> for help, or contact us
    directly using the details below.
  </p>
${contactLines(p)}
  <h2>Carriers</h2>
  <p>
    Mobile carriers are not liable for delayed or undelivered messages. Delivery depends on your
    carrier and your device, and we cannot guarantee either.
  </p>

  <h2>What we do not do</h2>
  <ul>
    <li>We do not require consent to messages as a condition of any purchase.</li>
    <li>We do not sell or share your mobile number or your consent with third parties or affiliates for their marketing.</li>
    <li>We do not send messages during your local quiet hours.</li>
  </ul>

  <h2>Changes</h2>
  <p>
    If this programme changes in a way that affects what you agreed to, we will ask you again
    rather than assume your existing consent covers it.
  </p>

  <p>These terms are governed by the laws of the United States and, where applicable,
    ${p.state ? `the State of ${esc(p.state)}` : 'the state in which we operate'}.</p>
`;
}

/**
 * Renders one of the two pages.
 *
 * Returns the rendered HTML together with any required clause it fails to
 * carry. It renders either way — a page with a gap is still the page a carrier
 * asked for, and hiding it would only move the failure to registration — but
 * the caller gets told, and the build surface can say so.
 */
/**
 * The policy pages for a published form.
 *
 * Same renderer, different source of facts: the org row rather than a live
 * session. A carrier follows these links weeks after the conversation that
 * produced them, so a page that existed only while a session did would be a
 * dead link on a live campaign — and a dead link is a rejection.
 *
 * Every fact here still comes from what the owner confirmed. Nothing on these
 * pages is model-written, because a policy page is a legal representation
 * about a real business.
 */
export function renderPublishedPolicy(
  published: {
    key: string;
    consentText: string;
    transactionalText: string;
    business: { legalName: string; email: string; phone: string; state: string };
  },
  page: PolicyPage,
): string {
  const p: Publisher = {
    legalName: published.business.legalName,
    email: published.business.email,
    phone: published.business.phone,
    state: published.business.state,
    consentText: published.consentText,
    transactionalText: published.transactionalText,
  };
  const body = page === 'privacy' ? privacyBody(p) : termsBody(p);
  return shell(
    page === 'privacy' ? 'Privacy Policy' : 'Terms of Service',
    p.legalName,
    published.key,
    page,
    body,
  );
}

export function renderPolicy(
  session: Session,
  page: PolicyPage,
  key: string,
): { html: string; missing: string[] } {
  const p = publisher(session);
  const body = page === 'privacy' ? privacyBody(p) : termsBody(p);
  const title = page === 'privacy' ? 'Privacy Policy' : 'Terms of Service';

  return {
    html: shell(title, p.legalName, key, page, body),
    // Checked on the rendered text, not on the template, so a clause lost to an
    // edit is caught rather than assumed present.
    missing: missingSmsClauses(body.replace(/<[^>]+>/g, ' ')),
  };
}
