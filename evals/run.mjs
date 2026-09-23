import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

/**
 * The Coach eval.
 *
 * Runs each frozen persona through a whole conversation and checks what ended
 * up in the Diagnosis. Two things make it cheap enough to run often:
 *
 *   - **No judge model.** Grading is a deterministic comparison against the
 *     persona's `expect` block. A model-graded rubric would be its own API
 *     bill and its own source of noise; the Diagnosis is structured data, so
 *     it does not need one.
 *
 *   - **Haiku plays the caller.** A keyword matcher cannot answer a real
 *     conversation — it repeats itself, the Coach correctly notices, and the
 *     run measures the harness instead of the product. A cheap model answering
 *     from a fixed fact sheet costs a fraction of the Coach's own turns.
 *
 * What it reports per persona: fields captured correctly, whether anything was
 * claimed that the caller never said, turns taken, and cost per conversation
 * read from agent_runs. That last one is the number every cost lever is judged
 * against.
 *
 * Usage:
 *   node evals/run.mjs                 # all personas, one trial
 *   node evals/run.mjs --only solo-iul
 *   node evals/run.mjs --trials 3
 *   node evals/run.mjs --label "sonnet-converse"   # tags the saved result
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * This runs as its own process, so it does not inherit the server's env.
 *
 * Same minimal reader the server uses, and the same rule: a variable already
 * set in the real environment wins over the file, so CI or a one-off override
 * is never silently replaced by whatever is on disk.
 */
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
const MAX_TURNS = 30;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const only = flag('only', null);
const trials = Number(flag('trials', '1'));
const label = flag('label', 'baseline');

const { personas } = JSON.parse(fs.readFileSync(path.join(HERE, 'personas.json'), 'utf8'));
const chosen = only ? personas.filter((p) => p.id === only) : personas;
if (!chosen.length) {
  console.error(`No persona matched --only ${only}`);
  process.exit(1);
}

const post = async (p, body) => {
  const res = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return res.json();
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  ...(process.env.ANTHROPIC_WORKSPACE_ID
    ? { defaultHeaders: { 'anthropic-workspace-id': process.env.ANTHROPIC_WORKSPACE_ID } }
    : {}),
});

/**
 * The simulated caller.
 *
 * Haiku, holding the fact sheet, answering as the agent would. The instruction
 * that matters is the last one: it must not invent facts the sheet does not
 * contain, because the whole point of the `mustNotClaim` check is to see
 * whether the Coach guesses — and a caller who guesses for it would hide that.
 */
async function reply(persona, transcript) {
  const res = await anthropic.messages.create({
    model: 'claude-haiku-4-5',
    max_tokens: 150,
    system:
      `You are a life insurance agent being interviewed about your practice. ` +
      `Answer naturally and briefly — one or two sentences, the way someone speaks.\n\n` +
      `These are the only facts you know about yourself:\n` +
      JSON.stringify(persona.facts, null, 2) +
      `\n\nIf you are asked something these facts do not cover, say you are not sure ` +
      `or that you do not know. Never invent a number, a name, a carrier or a date ` +
      `that is not written above. Do not volunteer everything at once — answer what ` +
      `was actually asked.`,
    messages: [
      {
        role: 'user',
        content:
          `Here is the conversation so far. Reply as the agent to the last thing ` +
          `Sage said.\n\n${transcript}`,
      },
    ],
  });
  return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

/** Reads a dotted path out of the Diagnosis draft. */
const at = (obj, dotted) =>
  dotted.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);

const same = (a, b) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((v, i) => String(v) === String(b[i]))
    : String(a) === String(b);

function grade(persona, draft) {
  const checks = [];

  for (const [field, want] of Object.entries(persona.expect ?? {})) {
    const got = at(draft, field);
    const pass =
      want === '*nonempty*'
        ? got !== undefined && got !== null && String(got).trim().length > 0
        : same(got, want);
    checks.push({ field, want, got: got ?? null, pass });
  }

  // The anti-guessing check: a field the caller never gave must not come back
  // asserted as heard. "assumed" and "missing" are both honest; "high" is not.
  for (const field of persona.mustNotClaim ?? []) {
    const confidence = (draft.confidence ?? {})[field];
    const pass = confidence !== 'high';
    checks.push({
      field: `${field} (not claimed)`,
      want: 'assumed | missing',
      got: confidence ?? 'absent',
      pass,
    });
  }

  return checks;
}

async function runOne(persona) {
  let session = await post('/api/sessions', { mode: 'live' });
  if (session.error) throw new Error(String(session.error).slice(0, 300));

  const said = () =>
    session.history.map((t) => `${t.role === 'assistant' ? 'Sage' : 'Agent'}: ${t.content}`).join('\n\n');

  let turns = 0;
  for (; turns < MAX_TURNS && !session.complete; turns++) {
    const answer = await reply(persona, said());
    const next = await post(`/api/sessions/${session.id}/turn`, { message: answer });
    if (next.error) {
      // A spend cap or a model failure ends the case rather than the run.
      return { persona: persona.id, error: String(next.error).slice(0, 200), turns, checks: [] };
    }
    session = next;
  }

  return {
    persona: persona.id,
    turns,
    complete: Boolean(session.complete),
    sessionId: session.id,
    checks: grade(persona, session.draft ?? {}),
  };
}

const results = [];
for (let trial = 1; trial <= trials; trial++) {
  for (const persona of chosen) {
    process.stdout.write(`  ${persona.id}${trials > 1 ? ` (trial ${trial})` : ''} … `);
    try {
      const r = await runOne(persona);
      results.push(r);
      if (r.error) {
        console.log(`ERROR — ${r.error}`);
      } else {
        const passed = r.checks.filter((c) => c.pass).length;
        console.log(`${passed}/${r.checks.length} checks, ${r.turns} turns${r.complete ? '' : ', did not finish'}`);
      }
    } catch (e) {
      results.push({ persona: persona.id, error: String(e).slice(0, 200), checks: [] });
      console.log(`ERROR — ${String(e).slice(0, 120)}`);
    }
  }
}

// ---------------------------------------------------------------- report
console.log('\n──── failures ────');
let anyFailure = false;
for (const r of results) {
  for (const c of r.checks.filter((x) => !x.pass)) {
    anyFailure = true;
    console.log(`  ${r.persona.padEnd(16)} ${c.field.padEnd(34)} want ${JSON.stringify(c.want)}  got ${JSON.stringify(c.got)}`);
  }
}
if (!anyFailure) console.log('  none');

const total = results.reduce((n, r) => n + r.checks.length, 0);
const passed = results.reduce((n, r) => n + r.checks.filter((c) => c.pass).length, 0);
const finished = results.filter((r) => r.complete).length;
const avgTurns = results.filter((r) => r.turns).reduce((n, r, _, a) => n + r.turns / a.length, 0);

console.log('\n──── summary ────');
console.log(`  label        ${label}`);
console.log(`  cases        ${results.length}`);
console.log(`  checks       ${passed}/${total} passed${total ? ` (${Math.round((100 * passed) / total)}%)` : ''}`);
console.log(`  finished     ${finished}/${results.length}`);
console.log(`  avg turns    ${avgTurns.toFixed(1)}`);
console.log('\n  Cost per conversation is not computed here — read it from agent_runs,');
console.log('  which is the only place cache writes and reads are priced correctly:');
console.log("    select round(sum(cost_usd)/count(distinct org_id),4) from agent_runs;");

const out = path.join(HERE, `result-${label}-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify({ label, when: new Date().toISOString(), results }, null, 2));
console.log(`\n  saved  ${path.relative(process.cwd(), out)}`);

process.exit(passed === total ? 0 : 1);
