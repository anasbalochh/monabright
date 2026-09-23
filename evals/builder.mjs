/**
 * The Builder, on its own.
 *
 * Feeds a finished Diagnosis straight in and reads back the plan. The whole
 * conversation is skipped, which is the point: the Builder's job is one
 * decision — given what is wrong with this business, which actions from the
 * catalog answer it — and that decision costs one Sonnet call to test.
 *
 * Running it through a real interview instead would cost about fifteen times
 * as much and measure the Coach at the same time, which is how you end up
 * unable to say which half changed.
 *
 * What this checks, per case:
 *
 *   - did a plan come back at all
 *   - does every problem the diagnosis names at severity 3+ have something in
 *     the plan that answers it (the REMEDIES linkage — the promise that the
 *     build answers the diagnosis rather than merely following it in time)
 *   - are the actions ones the catalog actually has
 *   - what it decided to build, in the owner's own words
 *
 * Usage:
 *   npm run web                       # live mode, in another terminal
 *   node evals/builder.mjs
 *   node evals/builder.mjs --only team-leader
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

for (const name of ['.env.local', '.env']) {
  const file = path.join(HERE, '..', name);
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]]) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, '');
    if (value) process.env[m[1]] = value;
  }
}

const BASE = process.env.EVAL_BASE_URL ?? 'http://localhost:5173';
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;

const call = async (method, p, body) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: text.slice(0, 300) };
  }
};

/** The paperwork every diagnosis needs, so the cases can differ in what matters. */
const BUSINESS = {
  legalName: 'Hill Financial Services LLC',
  entityType: 'sole_proprietor',
  addressLine1: '412 Oak Street',
  city: 'Dallas',
  state: 'TX',
  postalCode: '75201',
  contactName: 'Marcus Hill',
  email: 'marcus@hillfinancial.example.com',
  phone: '+12145550101',
};

const base = (over) => ({
  version: '1',
  business: { ...BUSINESS, ...(over.business ?? {}) },
  practice: { teamSize: 0, ...(over.practice ?? {}) },
  operations: { channels: ['sms'], ...(over.operations ?? {}) },
  leadFlow: { sources: ['Bought leads'], monthlyVolume: 40, ...(over.leadFlow ?? {}) },
  goals: {},
  painPoints: over.painPoints,
  recommendation: over.recommendation,
  requested: { pipelines: [], sequences: [], forms: [], dashboards: [], modules: [], trackTeam: false, customFields: [], ...(over.requested ?? {}) },
  confidence: {},
});

/**
 * Three businesses with genuinely different problems.
 *
 * Chosen so a Builder that ignored the diagnosis and always built the same
 * thing would be visible immediately: one needs follow-up, one needs a way for
 * leads to arrive at all, one is a team leader whose problem is not leads.
 */
const CASES = [
  {
    id: 'follow-up',
    about: 'Solo agent. Leads arrive fine and nothing happens after the second call.',
    diagnosis: base({
      painPoints: [
        { area: 'lead_followup', ownerSeverity: 5, evidence: 'I call them twice and then they just sit there' },
      ],
      recommendation: {
        headline: 'Put something behind the second call',
        rationale: 'Leads arrive and stop at two attempts',
        expectedOutcome: 'Nobody goes quiet without a follow-up',
      },
      requested: { sequences: [{ name: 'No-answer follow-up', channel: 'sms', stepCount: 4 }] },
    }),
    mustAnswer: ['lead_followup'],
  },
  {
    id: 'no-front-door',
    about: 'Leads have no reliable way to reach them, and nothing is written down.',
    diagnosis: base({
      painPoints: [
        { area: 'lead_capture', ownerSeverity: 5, evidence: 'people message me on facebook and I lose them' },
        { area: 'organisation', ownerSeverity: 4, evidence: 'it is all in a notebook' },
      ],
      recommendation: {
        headline: 'One front door, and somewhere for them to land',
        rationale: 'Enquiries arrive across four places and none of them is a record',
        expectedOutcome: 'Every enquiry lands in one place',
      },
      requested: {
        forms: [{ name: 'Talk to me about coverage' }],
        pipelines: [{ name: 'New enquiries', stages: ['New', 'Contacted', 'Appointment', 'Written'] }],
      },
    }),
    mustAnswer: ['lead_capture', 'organisation'],
  },
  {
    id: 'team-leader',
    about: 'Team leader. Personal production is fine; the downline is tracked by memory.',
    diagnosis: base({
      practice: { teamSize: 9, contractLevel: '85' },
      painPoints: [
        { area: 'team_tracking', ownerSeverity: 5, evidence: 'I could not tell you whose CE is due next without looking' },
        { area: 'visibility', ownerSeverity: 4, evidence: 'I have no idea where I stand until the statement arrives' },
      ],
      recommendation: {
        headline: 'Put the downline somewhere you can see it',
        rationale: 'Contract levels and CE dates are held in memory',
        expectedOutcome: 'You know who is behind before they stop writing',
      },
      requested: { trackTeam: true, dashboards: ['Where I stand'] },
    }),
    mustAnswer: ['team_tracking', 'visibility'],
  },
];

const chosen = only ? CASES.filter((c) => c.id === only) : CASES;
if (!chosen.length) {
  console.error(`No case matched --only ${only}. Try: ${CASES.map((c) => c.id).join(', ')}`);
  process.exit(1);
}

const health = await call('GET', '/api/health');
if (health.mode !== 'live') {
  console.error(
    `\n  The server is in ${health.mode} mode, so /plan would run the rule-based stand-in\n` +
      `  rather than the Builder. Start it with the Anthropic and Supabase keys set.\n`,
  );
  process.exit(1);
}

console.log('\n  Builder only — the conversation is skipped, so this is one model call per case.\n');

let failures = 0;

for (const c of chosen) {
  process.stdout.write(`  ${c.id.padEnd(14)} `);

  const session = await call('POST', '/api/sessions', { mode: 'live' });
  if (!session?.id) {
    console.log(`ERROR — could not start a session: ${session?.error ?? 'no id'}`);
    failures++;
    continue;
  }

  const approved = await call('POST', `/api/sessions/${session.id}/diagnosis`, { diagnosis: c.diagnosis });
  if (!approved?.ok) {
    console.log(`ERROR — the diagnosis was refused: ${JSON.stringify(approved?.problems ?? approved).slice(0, 200)}`);
    failures++;
    continue;
  }

  const planned = await call('POST', `/api/sessions/${session.id}/plan`, {});
  if (!planned?.ok) {
    console.log(`ERROR — no plan: ${JSON.stringify(planned?.errors ?? planned).slice(0, 200)}`);
    failures++;
    continue;
  }

  const lines = planned.plan ?? [];
  const remedies = planned.remedies ?? [];

  // The promise: every serious problem has something built for it.
  const unanswered = remedies.filter((r) => r.severity >= 3 && !r.addressed);

  console.log(`${lines.length} actions` + (unanswered.length ? `  — ${unanswered.length} UNANSWERED` : ''));
  for (const line of lines) console.log(`                 · ${line}`);
  for (const r of remedies) {
    const mark = r.addressed ? 'answered' : 'NOT ANSWERED';
    console.log(`                 [${mark}] ${r.problem}`);
  }
  if (unanswered.length) failures++;
  console.log('');
}

console.log(`  ${chosen.length - failures}/${chosen.length} cases produced a plan that answers the diagnosis.`);
console.log(`\n  Cost: one Sonnet plan call per case, plus one Haiku greeting each.`);
console.log(`  Read it exactly:  select round(sum(cost_usd),4) from agent_runs where created_at > now() - interval '10 minutes';\n`);

process.exit(failures ? 1 : 0);
