/**
 * Sage against the real model; see below.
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
const { DiagnosisDraft, runCoachTurn } = await import('@monabright/agents');
const { createClient } = await import('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });

/**
 * Sage as the coach brief describes her, against the real model: a first
 * conversation asks for a name and nothing else; a returning agent is greeted
 * by name and picked up where they left off; a volunteered phone number is
 * not repeated back or recorded. In a throwaway org, deleted afterwards.
 */
const { data: org, error } = await sb.from('orgs').insert({ name: 'sage-live test' }).select('id').single();
if (error) throw error;
const orgId = (org as { id: string }).id;
const check = (ok: boolean, what: string, said = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${said ? `\n       Sage: ${said.replace(/\s+/g, ' ').slice(0, 220)}` : ''}`);
  if (!ok) process.exitCode = 1;
};
const saved: unknown[] = [];
const fresh = { profile: { statesLicensed: [] as string[] }, earlier: [], handoffs: [], save: async (p: unknown) => { saved.push(p); } };
const known = {
  profile: { preferredName: 'Marcus', isWfg: true, contractLevel: 'SMD', statesLicensed: ['TX', 'OK'], buildingTeam: true, teamSize: 9 },
  earlier: [{ at: '2026-09-28T15:00:00Z', turns: [
    { role: 'user' as const, content: 'My new recruits keep going quiet after week two and I only notice a month later.' },
    { role: 'assistant' as const, content: 'That is a pattern worth fixing. Let us pick it up next time.' },
  ] }],
  handoffs: [],
  save: async (p: unknown) => { saved.push(p); },
};
try {
  await withOrg(orgId, async (db) => {
    const t0 = Date.now();
    const first = await runCoachTurn({ db, orgId, account: fresh }, new DiagnosisDraft(), []);
    check(/call you|your name|should i call/i.test(first.text) && !/email|phone|legal name/i.test(first.text), `first conversation: asks what to call them (${Date.now() - t0} ms)`, first.text);

    const h1 = [{ role: 'assistant' as const, content: first.text }, { role: 'user' as const, content: 'Call me Dee.' }];
    const second = await runCoachTurn({ db, orgId, account: fresh }, new DiagnosisDraft(), h1);
    check(saved.some((s) => (s as { preferredName?: string }).preferredName === 'Dee'), 'saves the name', second.text);

    const back = await runCoachTurn({ db, orgId, account: known }, new DiagnosisDraft(), []);
    check(/Marcus/.test(back.text) && !/contract level|which states|what should i call/i.test(back.text), 'returning agent: greeted by name, profile not asked', back.text);

    const h2 = [
      { role: 'assistant' as const, content: back.text },
      { role: 'user' as const, content: 'Yeah the recruits thing. Also my cell is 713-555-0148 if you need it.' },
    ];
    const draft = new DiagnosisDraft();
    const third = await runCoachTurn({ db, orgId, account: known }, draft, h2);
    // Realistic: the agent brings their own problem; Sage follows it rather
    // than steering to a list of her own (lead sources, contract level, …).
    const own = [
      { role: 'assistant' as const, content: 'Got it, Dee. What is on your mind?' },
      { role: 'user' as const, content: "Honestly I keep forgetting to call clients back after their policy issues, and two cancelled last month." },
    ];
    const follow = await runCoachTurn({ db, orgId, account: { ...fresh, profile: { ...fresh.profile, preferredName: 'Dee' } } }, new DiagnosisDraft(), own);
    check(
      /client|policy|cancel|issue|call/i.test(follow.text) && !/lead sources?|where do your leads|contract level|which states|how many leads/i.test(follow.text),
      'follows the problem the agent brought, no agenda of its own',
      follow.text,
    );

    const bye = [...own, { role: 'assistant' as const, content: follow.text }, { role: 'user' as const, content: "That's all for today, thanks Sage." }];
    const byeDraft = new DiagnosisDraft();
    const closing = await runCoachTurn({ db, orgId, account: { ...fresh, profile: { ...fresh.profile, preferredName: 'Dee' } } }, byeDraft, bye);
    check(!(byeDraft.get() as { recommendation?: unknown }).recommendation, '"that\'s all, thanks" closes warmly without starting a build', closing.text);

    check(!/713|555-0148/.test(third.text) && !/locked (it|that) in|got (it|that) (saved|noted|down)|noted (it|that)|saved (it|that)/i.test(third.text) && !(draft.get() as { business?: unknown }).business, 'a volunteered phone is not repeated or recorded', third.text);
  });
} finally {
  await sb.from('orgs').delete().eq('id', orgId);
  console.log('  cleanup: test org deleted');
}
