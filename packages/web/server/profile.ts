import { withOrg } from '@monabright/db';
import type { CoachAccount, DiagnosisDraft } from '@monabright/agents';

/**
 * The agent, as Sage knows them across conversations.
 *
 * Three layers of one account (see the agent_profiles migration): the
 * sign-up profile, entered once as form fields; the two names Sage asks for
 * once each; and memory of earlier conversations. Sage reads all three before
 * every turn, so nothing the agent already said has to be said again.
 *
 * Never a phone number, an email or a legal name. Those are the Workflow
 * Builder's, collected when a workflow is built.
 */

export interface AgentProfile {
  preferredName: string | null;
  workflowDisplayName: string | null;
  isWfg: boolean | null;
  agency: string | null;
  country: string | null;
  contractLevel: string | null;
  statesLicensed: string[];
  lifeLicensed: boolean | null;
  buildingTeam: boolean | null;
  teamSize: number | null;
}

interface Memory {
  conversations?: { id: string; startedAt: string; lastAt: string; turns: { role: 'user' | 'assistant'; content: string }[] }[];
  facts?: Record<string, unknown>;
  handoffs?: { at: string; headline: string; built?: boolean }[];
}

interface Row {
  id: string;
  user_id: string;
  preferred_name: string | null;
  workflow_display_name: string | null;
  is_wfg: boolean | null;
  agency: string | null;
  country: string | null;
  contract_level: string | null;
  states_licensed: string[] | null;
  life_licensed: boolean | null;
  building_team: boolean | null;
  team_size: number | null;
  memory: Memory | null;
}

/** How much is kept: enough to pick up a thread, not a transcript archive. */
const KEEP_CONVERSATIONS = 5;
const KEEP_TURNS = 24;

const EMPTY: AgentProfile = {
  preferredName: null,
  workflowDisplayName: null,
  isWfg: null,
  agency: null,
  country: null,
  contractLevel: null,
  statesLicensed: [],
  lifeLicensed: null,
  buildingTeam: null,
  teamSize: null,
};

function fromRow(r: Row | null): AgentProfile {
  if (!r) return { ...EMPTY };
  return {
    preferredName: r.preferred_name,
    workflowDisplayName: r.workflow_display_name,
    isWfg: r.is_wfg,
    agency: r.agency,
    country: r.country,
    contractLevel: r.contract_level,
    statesLicensed: r.states_licensed ?? [],
    lifeLicensed: r.life_licensed,
    buildingTeam: r.building_team,
    teamSize: r.team_size,
  };
}

const COLUMNS: Record<keyof AgentProfile, string> = {
  preferredName: 'preferred_name',
  workflowDisplayName: 'workflow_display_name',
  isWfg: 'is_wfg',
  agency: 'agency',
  country: 'country',
  contractLevel: 'contract_level',
  statesLicensed: 'states_licensed',
  lifeLicensed: 'life_licensed',
  buildingTeam: 'building_team',
  teamSize: 'team_size',
};

/**
 * What the sign-up form may write, checked here rather than trusted.
 * Unknown keys are dropped; text is trimmed and bounded; states are two
 * letters.
 */
export function cleanProfile(input: unknown): Partial<AgentProfile> {
  const i = (input ?? {}) as Record<string, unknown>;
  const out: Partial<AgentProfile> = {};
  const text = (v: unknown, max = 80) => {
    const t = typeof v === 'string' ? v.trim().slice(0, max) : '';
    return t || null;
  };
  const bool = (v: unknown) => (v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null);
  if ('preferredName' in i) out.preferredName = text(i.preferredName, 60);
  if ('workflowDisplayName' in i) out.workflowDisplayName = text(i.workflowDisplayName);
  if ('isWfg' in i) out.isWfg = bool(i.isWfg);
  if ('agency' in i) out.agency = text(i.agency);
  if ('country' in i) out.country = text(i.country, 40);
  if ('contractLevel' in i) out.contractLevel = text(i.contractLevel, 40);
  if ('statesLicensed' in i) {
    const raw = Array.isArray(i.statesLicensed) ? i.statesLicensed : String(i.statesLicensed ?? '').split(/[\s,]+/);
    out.statesLicensed = [...new Set(raw.map((s) => String(s).trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s)))];
  }
  if ('lifeLicensed' in i) out.lifeLicensed = bool(i.lifeLicensed);
  if ('buildingTeam' in i) out.buildingTeam = bool(i.buildingTeam);
  if ('teamSize' in i) {
    const n = Number(i.teamSize);
    out.teamSize = i.teamSize === '' || i.teamSize == null || !Number.isFinite(n) || n < 0 ? null : Math.floor(n);
  }
  return out;
}

async function row(orgId: string, userId: string): Promise<Row | null> {
  return withOrg(orgId, (db) => db.selectOne<Row>('agent_profiles', { user_id: userId }));
}

export async function getProfile(orgId: string, userId: string): Promise<AgentProfile> {
  return fromRow(await row(orgId, userId));
}

export async function saveProfile(orgId: string, userId: string, patch: Partial<AgentProfile>): Promise<AgentProfile> {
  const columns: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const [k, v] of Object.entries(patch)) columns[COLUMNS[k as keyof AgentProfile]] = v;
  const existing = await row(orgId, userId);
  await withOrg(orgId, async (db) => {
    if (existing) await db.update('agent_profiles', existing.id, columns);
    else await db.insert('agent_profiles', { user_id: userId, ...columns });
  });
  return getProfile(orgId, userId);
}

/**
 * Everything Sage needs about this person for one turn, and the way back.
 */
export async function coachAccount(orgId: string, userId: string, sessionId: string): Promise<CoachAccount> {
  const r = await row(orgId, userId);
  const memory: Memory = r?.memory ?? {};
  return {
    profile: fromRow(r),
    earlier: (memory.conversations ?? [])
      .filter((c) => c.id !== sessionId)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      .map((c) => ({ at: c.lastAt, turns: c.turns })),
    handoffs: memory.handoffs ?? [],
    save: async (patch) => {
      await saveProfile(orgId, userId, patch);
    },
  };
}

/**
 * The facts Sage carries into a new conversation: the sign-up profile, and
 * what earlier conversations learned. So "how many agents do you have" is
 * never asked of someone who said it last week.
 */
export async function seedDraft(orgId: string, userId: string, draft: DiagnosisDraft): Promise<void> {
  await seedBusiness(orgId, draft);
  const r = await row(orgId, userId);
  if (!r) return;
  // Facts about the business carry over; the problems a past workflow
  // answered do not. Seen: a client-retention handoff whose summary also
  // listed last week's recruit problem, already built.
  const { painPoints: _done, ...facts } = (r.memory?.facts ?? {}) as Record<string, unknown>;
  draft.merge(facts);
  const p = fromRow(r);
  const practice: Record<string, unknown> = {};
  if (p.contractLevel) practice.contractLevel = p.contractLevel;
  if (p.statesLicensed.length) practice.statesLicensed = p.statesLicensed;
  if (p.teamSize != null) practice.teamSize = p.teamSize;
  else if (p.buildingTeam === false) practice.teamSize = 0;
  if (Object.keys(practice).length) draft.merge({ practice });
}

/**
 * Writes this conversation into the account's memory: its last turns, what it
 * learned, and the workflow it handed off, if it did.
 */
export async function remember(
  orgId: string,
  userId: string,
  sessionId: string,
  startedAt: number,
  history: { role: 'user' | 'assistant'; content: string }[],
  draft: Record<string, unknown>,
): Promise<void> {
  const existing = await row(orgId, userId);
  const memory: Memory = existing?.memory ?? {};
  const now = new Date().toISOString();
  const others = (memory.conversations ?? []).filter((c) => c.id !== sessionId);
  const mine = {
    id: sessionId,
    startedAt: new Date(startedAt).toISOString(),
    lastAt: now,
    turns: history.slice(-KEEP_TURNS).map((t) => ({ role: t.role, content: redact(t.content).slice(0, 1200) })),
  };
  const conversations = [mine, ...others].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, KEEP_CONVERSATIONS);

  const { practice, leadFlow, operations, goals, painPoints } = draft as Record<string, unknown>;
  const facts = Object.fromEntries(
    Object.entries({ practice, leadFlow, operations, goals, painPoints }).filter(([, v]) => v !== undefined),
  );

  const headline = (draft as { recommendation?: { headline?: string } }).recommendation?.headline;
  const handoffs = [...(memory.handoffs ?? [])];
  if (headline && !handoffs.some((h) => h.headline === headline)) handoffs.unshift({ at: now, headline });

  const next: Memory = { conversations, facts, handoffs: handoffs.slice(0, 10) };
  await withOrg(orgId, async (db) => {
    if (existing) await db.update('agent_profiles', existing.id, { memory: next, updated_at: now });
    else await db.insert('agent_profiles', { user_id: userId, memory: next });
  });
}

/**
 * The business details the Builder already collected, for the next build.
 *
 * The Builder asks for legal name, address and contact details when it
 * builds; asking again for the second workflow was a blank form for things
 * the account already holds. Seeded into the notes the Builder works from —
 * Sage never asks for them and is never told them.
 */
async function seedBusiness(orgId: string, draft: DiagnosisDraft): Promise<void> {
  const org = await withOrg(orgId, (db) =>
    db.selectOne<{
      legal_name: string | null;
      entity_type: string | null;
      ein: string | null;
      address_line1: string | null;
      address_line2: string | null;
      city: string | null;
      state: string | null;
      postal_code: string | null;
      website: string | null;
      contact_name: string | null;
      contact_email: string | null;
      contact_phone: string | null;
    }>('orgs', {}),
  ).catch(() => null);
  if (!org?.legal_name) return;
  const business: Record<string, unknown> = {
    legalName: org.legal_name,
    ...(org.entity_type ? { entityType: org.entity_type } : {}),
    ...(org.ein ? { ein: org.ein } : {}),
    ...(org.address_line1 ? { addressLine1: org.address_line1 } : {}),
    ...(org.address_line2 ? { addressLine2: org.address_line2 } : {}),
    ...(org.city ? { city: org.city } : {}),
    ...(org.state ? { state: org.state } : {}),
    ...(org.postal_code ? { postalCode: org.postal_code } : {}),
    ...(org.website ? { website: org.website } : {}),
    ...(org.contact_name ? { contactName: org.contact_name } : {}),
    ...(org.contact_email ? { email: org.contact_email } : {}),
    ...(org.contact_phone ? { phone: org.contact_phone } : {}),
  };
  draft.merge({ business });
}

/**
 * A handed-off workflow that was actually built.
 *
 * Memory knew what was handed to the Builder, not what was built, and Sage
 * filled the gap: asked for a client check-in summarised (never built) that
 * morning, she said "you approved it earlier today" and would not set it up.
 */
export async function markBuilt(orgId: string, userId: string, headline: string): Promise<void> {
  const existing = await row(orgId, userId);
  const memory: Memory = existing?.memory ?? {};
  const handoffs = (memory.handoffs ?? []).map((h) => (h.headline === headline ? { ...h, built: true } : h));
  if (!existing || !handoffs.some((h) => h.headline === headline)) return;
  await withOrg(orgId, (db) => db.update('agent_profiles', existing.id, { memory: { ...memory, handoffs } }));
}

/**
 * What memory never keeps.
 *
 * The coach brief: Sage never asks for, stores or confirms a phone number or
 * an email — and never asks for a social security or card number. Memory
 * kept the agent's words as typed, so a number they volunteered was stored,
 * and read back to Sage in the next conversation's note. Masked here, before
 * anything is written; the Builder collects contact details itself.
 */
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[number]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[number]')
    .replace(/(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone]');
}
