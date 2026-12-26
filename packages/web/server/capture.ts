import { randomUUID } from 'node:crypto';
import { compliantConsent } from '@monabright/shared';
import { liveReady } from './coach-live.js';
import { addLead } from './crm.js';
import { getSession, type ConsentRecord, type Lead, type Session } from './sessions.js';

/**
 * The hosted lead capture form.
 *
 * This is the other half of a promise made in packages/blocks: form.create
 * says its consent boxes are "always unchecked and always optional", and this
 * is the renderer that has to be true to it.
 *
 * Two of the six carrier rejection causes in the brief live on this page:
 *
 *   "Consent tick-boxes are pre-ticked, or required to submit the form"
 *       Neither box carries `checked` or `required`. There is no field in
 *       form.create's schema that could add one, and nothing here reads such
 *       a field — so the rejection cannot be configured into existence.
 *
 *   "Texts sent before consent was given"
 *       Every box, ticked or not, produces a consent row recording what was
 *       shown and what was chosen. A decline is evidence too. sendSms() reads
 *       the latest row per channel and refuses when it is not a grant.
 *
 * A lead is captured whether or not they consent. Requiring consent to submit
 * is itself the first rejection cause, and a name you may not text is still a
 * name you may call.
 */

/** Public form key -> session id. */
const byKey = new Map<string, string>();

export interface CaptureForm {
  key: string;
  name: string;
  fields: { key: string; label: string; required: boolean }[];
  /** The exact wording beside the marketing box, stored with that consent. */
  consentText: string;
  /**
   * The wording beside the box for the lead's own enquiry and appointments.
   * Absent on forms published before each box kept its own wording.
   */
  transactionalText?: string;
}

/**
 * Publishes the form a build produced.
 *
 * The key is generated rather than taken from the slug: the slug is unique
 * within an org, but this URL is public and shared across all of them.
 */
export function publishForm(session: Session): CaptureForm | null {
  const created = session.plan?.plan.actions.find((a) => a.actionId === 'form.create');
  if (!created) return null;

  const input = (created.input ?? {}) as {
    name?: string;
    fields?: { key: string; label: string; required?: boolean }[];
  };
  const consent = session.plan?.plan.actions.find((a) => a.actionId === 'consent.enable');
  const wording = (consent?.input ?? {}) as { marketingText?: string; transactionalText?: string };
  const standard = compliantConsent(session.approved?.business.legalName ?? '');
  const consentText = wording.marketingText ?? standard.marketingText;
  const transactionalText = wording.transactionalText ?? standard.transactionalText;

  const form: CaptureForm = {
    key: randomUUID().slice(0, 8),
    name: input.name ?? 'Lead capture',
    fields: (input.fields ?? []).map((f) => ({
      key: f.key,
      label: f.label,
      required: Boolean(f.required),
    })),
    consentText,
    transactionalText,
  };

  session.capture = form;
  byKey.set(form.key, session.id);
  return form;
}

/** The conversation a public form key belongs to. Also serves its policy pages. */
export function sessionForFormKey(key: string): Promise<Session | undefined> {
  return sessionForKey(key);
}

async function sessionForKey(key: string): Promise<Session | undefined> {
  const id = byKey.get(key);
  if (!id) return undefined;
  const session = await getSession(id);
  // The session may have expired out from under the key.
  if (!session) byKey.delete(key);
  return session;
}

/** The one HTML escaper. Two of these could drift, and a drifted escaper is an injection. */
export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** The public page, or null when the key is unknown. */
/**
 * The form page, from whichever source has it.
 *
 * One renderer, two callers. The page a lead sees must not depend on whether
 * the build that produced it is still in memory, so the markup lives here once
 * and both the database-backed path and demo mode hand it the same four facts.
 */
export function formHtml(form: {
  key: string;
  name: string;
  fields: { key: string; label: string; required: boolean }[];
  consentText: string;
  transactionalText: string;
  owner: string;
}): string {
  const owner = form.owner;

  const field = (f: { key: string; label: string; required: boolean }) => `
      <label>
        <span>${esc(f.label)}${f.required ? ' *' : ''}</span>
        <input name="${esc(f.key)}" ${f.required ? 'required' : ''} />
      </label>`;

  // NOTE: neither consent input carries `checked` or `required`. That is the
  // whole point of this page — do not add either.
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(form.name)} — ${esc(owner)}</title>
<style>
  :root { color-scheme: light; }
  body { margin:0; background:oklch(97.6% .006 106); color:oklch(26% .02 150);
         font:15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         display:grid; place-items:start center; padding:40px 20px; }
  .card { width:100%; max-width:460px; background:#fff; border:1px solid oklch(90% .012 145);
          border-radius:14px; padding:28px; }
  h1 { margin:0 0 6px; font-size:20px; }
  .sub { margin:0 0 22px; color:oklch(52% .02 150); font-size:14px; }
  label { display:flex; flex-direction:column; gap:6px; margin-bottom:14px; }
  label span { font-size:12px; color:oklch(52% .02 150); }
  input[type=text], input:not([type]) { padding:10px 12px; border-radius:9px;
          border:1px solid oklch(90% .012 145); font:inherit; }
  input:focus { outline:none; border-color:oklch(55% .055 165); }
  /* row, not column: the generic label rule above stacks, and a checkbox
     floating above its own wording reads as two separate things. */
  .consent { display:flex; flex-direction:row; gap:10px; align-items:flex-start; margin:14px 0;
             font-size:13px; color:oklch(26% .02 150); }
  .consent input { margin-top:3px; }
  .consent b { display:block; font-weight:500; }
  .consent small { display:block; margin-top:3px; font-size:12px; color:oklch(52% .02 150); }
  .terms { font-size:12px; color:oklch(52% .02 150); border-top:1px solid oklch(90% .012 145);
           margin-top:18px; padding-top:14px; }
  .terms a { color:oklch(55% .055 165); }
  button { width:100%; margin-top:18px; padding:12px; border:none; border-radius:10px;
           background:oklch(55% .055 165); color:#fff; font:inherit; font-weight:500; cursor:pointer; }
  button:disabled { opacity:.6; cursor:default; }
  .problem { margin:14px 0 0; font-size:14px; color:oklch(50% .14 30); }
  .problem:empty { display:none; }
  .done { display:none; }
  .ok .done { display:block; }
  .ok form { display:none; }
</style>
</head><body>
<div class="card" id="card">
  <h1>${esc(form.name)}</h1>
  <p class="sub">${esc(owner)}</p>

  <form id="f">
    ${form.fields.map(field).join('')}

    <!-- Each box carries its own wording. One paragraph under both read as if
         the marketing wording covered appointment messages too, and a carrier
         checks that each box says what it covers. -->
    <label class="consent">
      <input type="checkbox" name="consent_marketing" value="yes" />
      <span>
        <b>Text or email me about coverage and offers. Optional.</b>
        <small>${esc(form.consentText)}</small>
      </span>
    </label>

    <label class="consent">
      <input type="checkbox" name="consent_transactional" value="yes" />
      <span>
        <b>Text or email me about my appointments and application. Optional.</b>
        <small>${esc(form.transactionalText)}</small>
      </span>
    </label>

    <!-- The links matter as much as the wording: a carrier reviewing this
         campaign follows them to check the policy says what this box says. -->
    <p class="terms">
      <a href="/f/${esc(form.key)}/privacy">Privacy Policy</a> ·
      <a href="/f/${esc(form.key)}/terms">Terms of Service</a>
    </p>
    <p class="problem" id="problem" role="alert"></p>
    <button type="submit">Send</button>
  </form>

  <div class="done">
    <h1>Thank you</h1>
    <p class="sub">We have your details and will be in touch.</p>
  </div>
</div>
<script>
  const form = document.getElementById('f');
  const problem = document.getElementById('problem');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = form.querySelector('button');
    if (button.disabled) return;
    const data = Object.fromEntries(new FormData(form).entries());
    button.disabled = true;
    button.textContent = 'Sending…';
    problem.textContent = '';
    try {
      const res = await fetch('/api/f/${form.key}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (res.ok) document.getElementById('card').classList.add('ok');
      else problem.textContent = (await res.json().catch(() => ({}))).error || 'That did not go through. Please try again in a minute.';
    } catch {
      problem.textContent = 'That did not go through. Check your internet connection and try again.';
    }
    button.disabled = false;
    button.textContent = 'Send';
  });
</script>
</body></html>`;
}

export interface SubmitMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * Records a lead and, separately, what they agreed to.
 *
 * A row is written for each box whether or not it was ticked. A decline is as
 * much a part of the audit trail as a grant — "we asked and they said no" is
 * the answer to a carrier complaint, where silence is not.
 */
/** The published form at a public key, served from the database. */
export function renderPublicForm(published: {
  key: string;
  name: string;
  fields: { key: string; label: string; required: boolean }[];
  consentText: string;
  transactionalText: string;
  business: { legalName: string };
}): string {
  return formHtml({
    key: published.key,
    name: published.name,
    fields: published.fields,
    consentText: published.consentText,
    transactionalText: published.transactionalText,
    owner: published.business.legalName,
  });
}

/**
 * The second box's wording. A form published before each box kept its own
 * wording has none, and gets the same compliant text new forms are given.
 */
function transactionalWording(session: Session): string {
  return (
    session.capture?.transactionalText ??
    compliantConsent(session.approved?.business.legalName ?? '').transactionalText
  );
}

/** Demo mode's form, from the session that produced it. */
export async function renderForm(key: string): Promise<string | null> {
  const session = await sessionForKey(key);
  const form = session?.capture;
  if (!session || !form) return null;
  return formHtml({
    key: form.key,
    name: form.name,
    fields: form.fields,
    consentText: form.consentText,
    transactionalText: transactionalWording(session),
    owner: session.approved?.business.legalName ?? 'this business',
  });
}

export async function submitLead(
  key: string,
  body: Record<string, unknown>,
  meta: SubmitMeta,
): Promise<{ ok: boolean; error?: string; lead?: Lead }> {
  const session = await sessionForKey(key);
  const form = session?.capture;
  if (!session || !form) return { ok: false, error: 'This form is no longer available.' };

  const value = (k: string) => String(body[k] ?? '').trim();
  const name =
    [value('first_name'), value('last_name')].filter(Boolean).join(' ') ||
    value('name') ||
    value('full_name');
  if (!name) return { ok: false, error: 'A name is required.' };

  const missing = form.fields.filter((f) => f.required && !value(f.key));
  if (missing.length) {
    return { ok: false, error: `Missing: ${missing.map((f) => f.label).join(', ')}` };
  }

  const contact = value('phone') || value('email') || value('mobile');
  const at = Date.now();

  // Both channels the box names ("Text or email me…"), for each kind — see
  // the same fix in public-form.ts.
  const consents: ConsentRecord[] = (['marketing', 'transactional'] as const).flatMap((kind) =>
    (['sms', 'email'] as const).map((channel) => ({
      channel,
      kind,
      granted: value(`consent_${kind}`) === 'yes',
      source: `form:${form.key}`,
      textShown: kind === 'marketing' ? form.consentText : transactionalWording(session),
      at,
    })),
  );

  const lead: Lead = {
    id: randomUUID(),
    name,
    contact,
    stage: session.board?.stages[0] ?? 'New',
    sample: false,
    createdAt: at,
    consents,
  };

  if (session.board) session.board.leads.unshift(lead);

  /**
   * Live mode writes the real rows, through the same path the board uses.
   *
   * It used to write a contact and its consents here and stop, which left two
   * holes. A lead who arrived through the form never got an `opportunity`, so
   * they were in the database and nowhere on the owner's board — the one place
   * they were supposed to appear. And somebody filling the form twice, or a
   * client who was already a contact, hit the unique index on (org_id, phone)
   * and the whole submission threw: a real person, on a public page, told
   * their enquiry could not be accepted because they had enquired before.
   *
   * addLead() handles both, so this calls it rather than keeping a second
   * copy of the same logic that would drift.
   */
  if (session.mode === 'live' && liveReady().ok) {
    const added = await addLead(session.orgId, {
      name,
      // The form has its own fields, so nothing here is guessed apart.
      firstName: value('first_name') || undefined,
      lastName: value('last_name') || undefined,
      email: value('email') || undefined,
      phone: value('phone') || value('mobile') || undefined,
      source: `form:${form.key}`,
      consents,
      meta,
    });

    if (!added.ok) return { ok: false, error: added.error };

    // The follow-up is started by addLead(), even when they consented to
    // nothing: the runner asks the send gate on every step, so an enrolment
    // is a question rather than a promise.

    return { ok: true, lead: added.lead };
  }

  return { ok: true, lead };
}
