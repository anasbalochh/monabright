import { compliantConsent } from '@monabright/shared';
import { createClient } from '@supabase/supabase-js';

/**
 * Resolving a public form address.
 *
 * `/f/<key>` is the one URL in this product that belongs to a client rather
 * than to us — it goes on their business card, in their bio, at the bottom of
 * a text. So the thing it resolves against has to outlive everything: a
 * session, a deploy, a restart.
 *
 * It used to resolve against a Map in the web server, keyed to a conversation.
 * The form row was in Postgres and unreachable; the URL was reachable and
 * temporary. A client's link stopped working when their session expired and
 * nothing said so.
 *
 * ## Why this reads with the service key
 *
 * A lead opening this page is nobody — no login, no JWT, no org. So the lookup
 * cannot be org-scoped the way everything else is: the whole point is that the
 * key is what identifies the org.
 *
 * That makes this the one read in the product that deliberately spans tenants,
 * so it is written to be narrow rather than convenient. It selects a fixed
 * column list from one table by one indexed unique key, returns the single row
 * or nothing, and exposes no way to ask a different question. Nothing here
 * takes a filter from the caller.
 */

let client: ReturnType<typeof createClient> | null = null;
function admin() {
  if (!client) {
    client = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } },
    );
  }
  return client;
}

interface FormRow {
  id: string;
  org_id: string;
  name: string | null;
  fields: { key: string; label: string; required?: boolean }[] | null;
  consent_text: string | null;
  public_key: string | null;
}

interface OrgRow {
  name: string | null;
  legal_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  state: string | null;
}

export interface PublicForm {
  orgId: string;
  formId: string;
  key: string;
  name: string;
  fields: { key: string; label: string; required: boolean }[];
  /** The wording beside the marketing box. */
  consentText: string;
  /** The wording beside the box for the lead's own enquiry and appointments. */
  transactionalText: string;
  /** The publisher, for the form header and the policy pages. */
  business: {
    legalName: string;
    email: string;
    phone: string;
    state: string;
  };
}

/**
 * The form at this address, or null.
 *
 * Two reads rather than a join: PostgREST would need an explicit foreign-key
 * relationship name for an embed, and two indexed point lookups on a page that
 * a lead loads once is not where this product's time goes.
 */
export async function publicFormByKey(key: string): Promise<PublicForm | null> {
  if (!key || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;

  const { data, error } = await admin()
    .from('forms')
    .select('id, org_id, name, fields, consent_text, public_key')
    .eq('public_key', key)
    .maybeSingle();

  // The client is untyped, so the row shape is asserted once, here, rather
  // than leaking `any` through every field access below.
  const form = data as unknown as FormRow | null;
  if (error || !form) return null;

  const { data: orgData } = await admin()
    .from('orgs')
    .select('name, legal_name, contact_email, contact_phone, state')
    .eq('id', form.org_id)
    .maybeSingle();
  const org = orgData as unknown as OrgRow | null;
  // The name they signed up with, until the legal one is on file: a policy
  // page that says "this business" is one a carrier turns down.
  const publisher = org?.legal_name || org?.name || '';

  /**
   * The wording shown beside the boxes comes from the consent record, not from
   * this form's own row.
   *
   * form.create writes a placeholder there on purpose — the real text is
   * approved once, by consent.enable, and a carrier reviewing the campaign
   * checks that the box, the Privacy Policy and the Terms all say the same
   * thing. Reading it from one place is what stops them drifting apart.
   */
  const { data: consentData } = await admin()
    .from('forms')
    .select('consent_text, transactional_text')
    .eq('org_id', form.org_id)
    .eq('slug', 'consent')
    .maybeSingle();
  const consentForm = consentData as unknown as {
    consent_text: string;
    transactional_text: string | null;
  } | null;

  const consentText = consentForm?.consent_text ?? form.consent_text ?? '';
  // Consent switched on before the second box kept its own wording: the same
  // compliant text code writes for it now, in the business's own name.
  const transactionalText =
    consentForm?.transactional_text ?? compliantConsent(publisher).transactionalText;

  return {
    orgId: form.org_id,
    formId: form.id,
    key,
    name: form.name ?? 'Lead capture',
    fields: Array.isArray(form.fields)
      ? form.fields.map((f) => ({
          key: f.key,
          label: f.label,
          required: Boolean(f.required),
        }))
      : [],
    consentText,
    transactionalText,
    business: {
      legalName: publisher || 'this business',
      email: org?.contact_email ?? '',
      phone: org?.contact_phone ?? '',
      state: org?.state ?? '',
    },
  };
}

/**
 * A lead arriving through a published form.
 *
 * Everything the session path did, against the org the key resolves to rather
 * than the conversation that happened to create it. Consent is recorded the
 * same way and for the same reason: a decline is evidence too, and the answer
 * to a carrier complaint is the wording that was on the screen.
 */
export async function submitPublicLead(
  form: PublicForm,
  body: Record<string, unknown>,
  meta: { ip?: string; userAgent?: string },
): Promise<{ ok: boolean; error?: string }> {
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

  const at = Date.now();
  /**
   * One row per channel the box names, for each kind.
   *
   * The boxes read "Text or email me…", and only an sms row was written — so
   * a lead who ticked it was refused every email follow-up as no_consent.
   * Found building a CRM in production and submitting its form.
   */
  const consents = (['marketing', 'transactional'] as const).flatMap((kind) =>
    (['sms', 'email'] as const).map((channel) => ({
      channel,
      kind,
      granted: value(`consent_${kind}`) === 'yes',
      source: `form:${form.key}`,
      // The wording beside the box this row is for, not the other one.
      textShown: kind === 'marketing' ? form.consentText : form.transactionalText,
      at,
    })),
  );

  const { addLead } = await import('./crm.js');
  const added = await addLead(form.orgId, {
    name,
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
  // nothing: the runner asks the send gate on every step, so an enrolment is
  // a question rather than a promise.

  return { ok: true };
}

/**
 * The public key of the newest lead form this org has.
 *
 * The CRM's "Your lead form" link came from the form the current
 * conversation built. A second build that added only a workflow had no
 * form of its own, and the account's existing form disappeared from the
 * sidebar.
 */
export async function latestFormKey(orgId: string): Promise<string | null> {
  if (!orgId || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const { data } = await admin()
    .from('forms')
    .select('public_key, created_at')
    .eq('org_id', orgId)
    .not('public_key', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as { public_key?: string } | null)?.public_key ?? null;
}
