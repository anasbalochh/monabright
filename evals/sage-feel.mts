/**
 * How a conversation reads, start to finish — for a person to judge.
 *
 * Prints every reply and its time, for one realistic agent. Run it twice to
 * compare models:
 *   npx tsx evals/sage-feel.mts
 *   MODEL_COACH_CONVERSE=claude-sonnet-5 npx tsx evals/sage-feel.mts
 * Throwaway org, deleted afterwards.
 */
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

const { data: org, error } = await sb.from('orgs').insert({ name: 'sage-feel test' }).select('id').single();
if (error) throw error;
const orgId = (org as { id: string }).id;
const account = {
  profile: { preferredName: 'Mona' } as Record<string, unknown>,
  earlier: [],
  handoffs: [],
  save: async (p: Record<string, unknown>) => Object.assign(account.profile, p),
};

const said = [
  "I'm just struggling a bit, I'm trying to get leads but it's been really hard getting leads",
  "Yes WFG. I'm an Associate in Texas, been doing this about 8 months.",
  'Mostly friends and family and some Facebook posts. When people reach out I message them back but half of them never reply and then I just forget about them.',
  'Yeah that is exactly it. I just feel like I am bad at this sometimes.',
];

console.log(`  model: ${process.env.MODEL_COACH_CONVERSE ?? 'default (haiku)'}`);
try {
  const draft = new DiagnosisDraft();
  const history: { role: 'user' | 'assistant'; content: string }[] = [
    { role: 'assistant', content: "Hi Mona, I'm Sage — your business coach, here to guide you through your challenges. What's on your mind today?" },
  ];
  let questions = 0;
  for (const s of said) {
    history.push({ role: 'user', content: s });
    const t0 = Date.now();
    const r = await withOrg(orgId, (db) => runCoachTurn({ db, orgId, account } as never, draft, history));
    history.push({ role: 'assistant', content: r.text });
    if (r.text.trim().endsWith('?')) questions += 1;
    console.log(`\n  Mona: ${s}\n  Sage (${((Date.now() - t0) / 1000).toFixed(1)}s): ${r.text}`);
  }
  console.log(`\n  replies ending on a question: ${questions} of ${said.length}`);
} finally {
  await sb.from('orgs').delete().eq('id', orgId);
}
