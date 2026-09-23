/**
 * The free end-to-end check.
 *
 * Drives a whole conversation through the running server in demo mode, then
 * approves the Diagnosis, plans the build, and applies it — the same schema,
 * the same action catalog, the same dependency ordering and the same sending
 * ceiling the live path uses. No model is called and nothing is billed.
 *
 * What it does NOT cover, said plainly so nobody mistakes a green run for a
 * working Coach: the conversation here is scripted, so this proves the
 * pipeline, not the questioning. Whether the Coach asks well and records what
 * she heard needs a real model, and that is `run.mjs`.
 *
 * Between them: this one runs on every change for nothing, that one runs when
 * a prompt or a model route changes and costs about a dollar fifty.
 *
 * Usage:
 *   npm run web                 # in one terminal, with no ANTHROPIC_API_KEY
 *   node evals/smoke.mjs
 */

const BASE = process.env.EVAL_BASE_URL ?? 'http://localhost:5173';
const MAX_TURNS = 60;

const call = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
};

const fail = (why, detail) => {
  console.error(`\n  FAILED: ${why}`);
  if (detail !== undefined) console.error('  ' + JSON.stringify(detail, null, 2).slice(0, 1200));
  process.exit(1);
};

/**
 * Answers the scripted interview by reading the question.
 *
 * Matched on the question rather than walked as a list, and the difference is
 * not stylistic. The script refuses an answer it cannot parse and asks again,
 * so a fixed list drifts out of step on the first retry and every answer after
 * it lands on the wrong question. That failure looks exactly like a broken
 * pipeline, which is the one thing this check must never fake.
 *
 * The answers are deliberately a bit untidy — "honestly nothing happens" — so
 * the parsing is exercised rather than fed clean input.
 */
const ANSWERS = [
  [/what should i call you/i, 'Marcus Hill'],
  [/how long have you been writing/i, "six years, I'm at 85"],
  [/which states are you licensed in/i, 'TX and OK'],
  [/what do you mostly write/i, 'mostly IUL, some term'],
  [/building a team, or writing on your own/i, 'building a team, three people under me'],
  [/where do your leads come from/i, 'bought leads and referrals, about 10 a week'],
  [/does not pick.*up, what actually happens/is, 'honestly nothing. I call twice and then they just sit there'],
  [/what are you using to keep track/i, 'a spreadsheet'],
  [/should it text, email, or both/is, 'both, and yes I book appointments'],
  [/good next twelve months look like/is, '60 cases'],
  [/continuing education due/i, 'March 2027'],
  [/legal name of your business/i, 'Hill Financial Services LLC'],
  [/sole proprietorship, an llc, a corporation/i, 'LLC'],
  [/best email and mobile/i, 'marcus@hillfinancial.example.com and +12145550101'],
  [/address the business is registered at/i, '412 Oak Street, Dallas, TX, 75201'],
  [/website of your own/i, 'https://hillfinancial.example.com'],
];

/** What to say to whatever was just asked. */
function answerTo(question) {
  for (const [pattern, answer] of ANSWERS) if (pattern.test(question)) return answer;
  return null;
}

/**
 * Demo mode is asked for, not arranged.
 *
 * The route takes the mode per conversation, so this runs against a server in
 * either mode and never has to be started a particular way. That matters more
 * than it looks: a check that only works when the environment is stripped is a
 * check nobody runs, and one that quietly falls back to live mode would bill
 * for a smoke test.
 */
const created = await call('POST', '/api/sessions', { mode: 'demo' });
if (created.body?.mode && created.body.mode !== 'demo') {
  fail(`asked for demo mode and got ${created.body.mode}. Refusing to bill a smoke test.`, created.body);
}
console.log('  mode: demo — scripted conversation, no model called, nothing billed\n');
const id = created.body?.id ?? created.body?.session?.id;
if (!id) fail('could not start a conversation', created.body);

let turns = 0;
let state = created.body;
let unmatched = 0;

while (turns < MAX_TURNS && !state?.complete) {
  const history = state?.history ?? [];
  const question = [...history].reverse().find((t) => t.role === 'assistant')?.content ?? '';

  const answer = answerTo(question);
  if (answer === null) {
    // A question nothing answers is worth saying out loud rather than papering
    // over with "yes" — it usually means the script gained a step and this
    // file did not.
    unmatched++;
    if (unmatched > 3) {
      fail('several questions had no matching answer — the script has moved on from this file', {
        question: question.slice(0, 200),
      });
    }
  }

  const res = await call('POST', `/api/sessions/${id}/turn`, { message: answer ?? 'not sure' });
  if (res.status !== 200) fail(`turn ${turns + 1} was refused`, res.body);
  state = res.body;
  turns++;
}

if (!state?.complete) fail(`the interview did not finish in ${MAX_TURNS} turns`, { turns });
console.log(`  conversation: ${turns} turns, finished`);

// The Diagnosis the conversation produced, approved as-is.
const draft = state?.draft ?? state?.diagnosis;
if (!draft) fail('the conversation produced no diagnosis', state);

const approved = await call('POST', `/api/sessions/${id}/diagnosis`, { diagnosis: draft });
if (!approved.body?.ok) {
  // Not a crash: the schema refusing a draft is the schema doing its job, and
  // the problems it lists are the useful output.
  fail('the diagnosis did not satisfy the schema', approved.body?.problems ?? approved.body);
}
console.log('  diagnosis:   accepted by the real schema');

const planned = await call('POST', `/api/sessions/${id}/plan`, {});
if (!planned.body?.ok) fail('no build plan was produced', planned.body?.errors ?? planned.body);

// `plan` on the session view is the preview lines themselves, not an object
// wrapping them. Reading it wrongly reports a healthy build as zero actions,
// which is the kind of green-looking failure this check exists to avoid.
const lines = planned.body?.plan ?? [];
if (!Array.isArray(lines) || lines.length === 0) {
  fail('the plan came back empty — a complete diagnosis should build something', planned.body);
}
console.log(`  plan:        ${lines.length} actions`);
for (const line of lines) console.log(`                 - ${line}`);

/**
 * Applying it, which needs a signed-in user when auth is configured.
 *
 * Deliberately not worked around. A configured deployment must not let an
 * unauthenticated caller rebuild the CRM, and a smoke test that quietly proved
 * otherwise would be proving the wrong thing. So: sign in if credentials were
 * supplied, and otherwise stop here and say which half ran.
 */
const email = process.env.SMOKE_EMAIL;
const password = process.env.SMOKE_PASSWORD;
let token = null;

if (email && password) {
  const signedIn = await call('POST', '/api/auth/signin', { email, password });
  token = signedIn.body?.session?.access_token ?? signedIn.body?.access_token ?? null;
  if (!token) fail('SMOKE_EMAIL/SMOKE_PASSWORD were set but sign-in failed', signedIn.body);
}

const built = await fetch(`${BASE}/api/sessions/${id}/build`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  body: '{}',
}).then((r) => r.json().catch(() => null));

if (built?.ok) {
  const effects = built?.built?.effects ?? [];
  console.log(`  build:       applied, ${effects.length} rows created`);
  console.log('\n  OK — schema, catalog, ordering, ceiling and executor all ran.');
} else if (built?.error === 'Sign in to continue.') {
  console.log('  build:       skipped — auth is configured and no SMOKE_EMAIL/SMOKE_PASSWORD given');
  console.log('\n  OK as far as it goes — conversation, schema, catalog and ordering all ran.');
  console.log('  The executor did not. Set SMOKE_EMAIL and SMOKE_PASSWORD to cover it.');
} else {
  fail('the build did not apply', built?.built ?? built);
}

console.log('  Not covered either way: whether the Coach asks well. That needs run.mjs and a key.\n');
