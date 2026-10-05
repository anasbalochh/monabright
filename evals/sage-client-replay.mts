/**
 * The client replay against the real model; see below.
 * back as Sage would — in a throwaway org that is deleted afterwards.
 * Costs nothing; no model is called.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
for (const name of ['.env.local', '.env']) {
  const file = join(HERE, '..', name);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]!]) continue;
    const value = m[2]!.trim().replace(/^["']|["']$/g, '');
    if (value) process.env[m[1]!] = value;
  }
}

const { withOrg } = await import('@monabright/db');
const { DiagnosisDraft, runCoachTurn, FIRST_HELLO } = await import('@monabright/agents');
const { createClient } = await import('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

/**
 * The client's own conversation of 5 October, replayed against the real
 * model, word for word on the agent's side. What went wrong then: "Got it —
 * Mona it is." on every reply, questions with nothing in them, and a last
 * reply of nothing but "Got it — Mona it is." In a throwaway org.
 */
const { data: org, error } = await sb.from('orgs').insert({ name: 'client-replay test' }).select('id').single();
if (error) throw error;
const orgId = (org as { id: string }).id;
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
const account = {
  profile: { statesLicensed: [] as string[] } as Record<string, unknown>,
  earlier: [],
  handoffs: [],
  save: async (patch: Record<string, unknown>) => {
    Object.assign(account.profile, patch);
  },
};
const agentSays = [
  'hey my name is Moana',
  'my name is Mona m o n a',
  "I'm just struggling a little bit because yeah I'm trying to get leads but it's really been hard getting leads",
  'generating them myself',
  "it's just hard to follow up sometimes it's people coming and you try to reach out they don't respond and yeah so you get ignored and it's just hard to to convert them",
];
const history: { role: 'user' | 'assistant'; content: string }[] = [];
const draft = new DiagnosisDraft();
try {
  await withOrg(orgId, async (db) => {
    const first = await runCoachTurn({ db, orgId, account } as never, draft, []);
    history.push({ role: 'assistant', content: first.text });
    console.log(`  Sage: ${first.text}`);
    check(first.text === FIRST_HELLO, 'opens with the business-coach hello, not "coach at Monabright"');
    for (const said of agentSays) {
      history.push({ role: 'user', content: said });
      const t0 = Date.now();
      const out = await runCoachTurn({ db, orgId, account } as never, draft, history);
      history.push({ role: 'assistant', content: out.text });
      console.log(`  Them: ${said}\n  Sage (${Date.now() - t0} ms): ${out.text.replace(/\s+/g, ' ')}`);
    }
  });
  const replies = history.filter((m) => m.role === 'assistant').slice(1).map((m) => m.content);
  check(account.profile.preferredName === 'Mona', `the corrected name is the one kept (${String(account.profile.preferredName)})`);
  const gotIt = replies.filter((r) => /^got it/i.test(r.trim())).length;
  check(gotIt <= 1, `"Got it" opens at most one reply (${gotIt})`);
  check(replies.slice(2).every((r) => !/mona it is/i.test(r)), 'the name is not repeated back after it is settled');
  check(replies.every((r) => r.trim().length > 40), 'no reply is just an acknowledgement');
  const last = replies.at(-1) ?? '';
  check(!/\?\s*$/.test(last) || last.split(/[.!?]/).filter((x) => x.trim().length > 15).length >= 2, 'the last reply gives something before any question');
} finally {
  await sb.from('orgs').delete().eq('id', orgId);
  console.log('  cleanup: test org deleted');
  if (failed) process.exitCode = 1;
}
