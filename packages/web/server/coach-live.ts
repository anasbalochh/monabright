import { withOrg } from '@monabright/db';
import { planBuild, runCoachTurn, type DiagnosisDraft } from '@monabright/agents';
import { applyPlan } from '@monabright/blocks';
import type { BuildPlan, Diagnosis } from '@monabright/shared';
import type { Session } from './sessions.js';
import { coachAccount, remember } from './profile.js';

/**
 * Live mode.
 *
 * The browser never sees a model. Every call goes through runAgent, which
 * means every call still becomes an agent_runs row with its messages, tokens,
 * cost and latency — the rule holds whether the conversation started from a
 * phone call or from this page.
 */

export function liveReady(): { ok: boolean; missing: string[] } {
  const missing = ['ANTHROPIC_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(
    (k) => !process.env[k],
  );
  return { ok: missing.length === 0, missing };
}

/**
 * Live mode writes real rows, and every one of them is foreign-keyed to an
 * org — including the very first agent_runs row, which is written before the
 * Coach has said a word. A session's orgId is a fresh uuid, so without this
 * the first live turn dies on agent_runs_org_id_fkey.
 */
async function ensureLiveOrg(orgId: string): Promise<void> {
  await withOrg(orgId, async (db) => {
    const existing = await db.selectOne<{ id: string }>('orgs', { id: orgId });
    if (existing) return;
    await db.insert('orgs', { name: 'New conversation' });
  });
}

/**
 * Put the confirmed business details on the org.
 *
 * Everything a carrier registration needs, copied straight from the approved
 * Diagnosis. Code copies them rather than the Builder passing them as action
 * arguments, and that is not fussiness: carriers match a legal name against
 * tax records character for character, so a model anywhere in this path is a
 * model in a position to fail a registration by tidying a suffix. Same
 * reasoning that keeps the generated Privacy Policy free of model-written
 * text.
 *
 * brand_tier is the one that matters operationally: sequence.create reads it
 * to size SMS against the right daily ceiling, so it has to be on the org
 * before any sequence is built, not after.
 *
 * It is a CLAIM until a registration comes back. What is written here is what
 * the owner said their entity type is; what a registrar assigns lands in
 * a2p_registrations.assigned_tier and is copied over on approval. The two are
 * kept apart deliberately — sizing a sequence against a claim is a guess, and
 * it should be legible as one.
 */
export async function syncLiveOrg(session: Session, diagnosis: Diagnosis): Promise<void> {
  const b = diagnosis.business;
  const tier = b.entityType === 'sole_proprietor' ? 'sole_proprietor' : 'standard';
  await withOrg(session.orgId, (db) =>
    db.update('orgs', session.orgId, {
      name: b.legalName,
      legal_name: b.legalName,
      entity_type: b.entityType,
      ein: b.ein ?? null,
      brand_tier: tier,
      address_line1: b.addressLine1,
      address_line2: b.addressLine2 ?? null,
      city: b.city,
      state: b.state,
      postal_code: b.postalCode,
      website: b.website ?? null,
      contact_name: b.contactName,
      contact_email: b.email,
      contact_phone: b.phone,
    }),
  );
}

export async function liveTurn(
  session: Session,
  draft: DiagnosisDraft,
): Promise<{ reply: string; runId: string }> {
  await ensureLiveOrg(session.orgId);
  // The agent, across every conversation: profile, names, memory. Only for a
  // signed-in agent — an anonymous conversation has no account to remember.
  const account = session.owner ? await coachAccount(session.orgId, session.owner, session.id) : undefined;
  const result = await withOrg(session.orgId, async (db) =>
    runCoachTurn(
      { db, orgId: session.orgId, channel: session.channel, account },
      draft,
      session.history.map((t) => ({ role: t.role, content: t.content })),
    ),
  );
  if (session.owner) {
    // Remembered after every turn rather than at the end: a conversation
    // simply stops when the agent closes the tab, and there is no "end".
    try {
      await remember(
        session.orgId,
        session.owner,
        session.id,
        session.createdAt,
        [...session.history, { role: 'assistant' as const, content: result.text }].map((t) => ({ role: t.role, content: t.content })),
        draft.get(),
      );
    } catch (err) {
      console.error('could not remember the conversation:', err instanceof Error ? err.message : err);
    }
  }
  return { reply: result.text, runId: result.runId };
}

export async function livePlan(
  session: Session,
  diagnosis: Diagnosis,
): Promise<{ ok: boolean; plan?: BuildPlan; lines: string[]; errors?: string[]; runId: string }> {
  return withOrg(session.orgId, async (db) => {
    const result = await planBuild(db, diagnosis);
    return {
      ok: result.ok,
      plan: result.plan,
      lines: result.preview ?? [],
      errors: result.errors,
      runId: result.runId,
    };
  });
}

export async function liveApply(session: Session, plan: BuildPlan) {
  // The plan is stored before it is applied, so a partial build is always
  // traceable back to what the owner approved.
  //
  // build_plans.diagnosis_id is NOT NULL, so the approved Diagnosis is
  // persisted first — the chain conversation -> diagnosis -> plan -> effects
  // is what makes a build supportable months later. The column is "actions",
  // and it holds the action list rather than the plan wrapper.
  const buildPlanId = await withOrg(session.orgId, async (db) => {
    const { id: diagnosisId } = await db.insert('diagnoses', {
      data: session.approved ?? {},
      approved_at: new Date().toISOString(),
    });
    const { id } = await db.insert('build_plans', {
      diagnosis_id: diagnosisId,
      actions: plan.actions,
      status: 'approved',
    });
    return id;
  });
  return applyPlan(session.orgId, buildPlanId, plan);
}

/**
 * What the owner's texts are waiting on, if anything.
 *
 * A registration that could not be submitted is saved as blocked rather than
 * failing the build (see a2p.register), so the build screen has to say so —
 * otherwise "Built." reads as "texts are going out", and they are not.
 */
export async function registrationHold(orgId: string): Promise<string | null> {
  const row = await withOrg(orgId, (db) =>
    db.selectOne<{ blocked_on: string | null }>('a2p_registrations', { status: 'blocked' }),
  );
  return row?.blocked_on ?? null;
}
