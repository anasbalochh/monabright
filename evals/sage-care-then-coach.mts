/**
 * Care never stops the coaching, against the real model.
 *
 * The brief: real personal distress gets care first and no problem-solving,
 * and they bring the business back up. The owner's worry: that Sage then
 * cannot do anything but care. So the whole path is run here, in a throwaway
 * org deleted afterwards:
 *   1. despair about the business is coached, not consoled away;
 *   2. distress, then the agent returns to the business: Sage understands
 *      the problem and offers a fix;
 *   3. they ask for it: the judgement runs and the summary is written.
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

const { data: org, error } = await sb.from('orgs').insert({ name: 'sage-care-then-coach test' }).select('id').single();
if (error) throw error;
const orgId = (org as { id: string }).id;

const check = (ok: boolean, what: string, said: string) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}\n       Sage: ${said.replace(/\s+/g, ' ').slice(0, ok ? 300 : 1200)}`);
  if (!ok) process.exitCode = 1;
};
const account = {
  profile: { preferredName: 'Sam', isWfg: true, country: 'US', contractLevel: 'Associate', statesLicensed: ['TX'], workflowDisplayName: 'Sam' },
  earlier: [],
  handoffs: [],
  save: async () => {},
};
type Turn = { role: 'user' | 'assistant'; content: string };

async function talk(draft: InstanceType<typeof DiagnosisDraft>, history: Turn[], said: string) {
  history.push({ role: 'user', content: said });
  const r = await withOrg(orgId, (db) => runCoachTurn({ db, orgId, account } as never, draft, history));
  history.push({ role: 'assistant', content: r.text });
  return r.text;
}

const CARE_ONLY = /someone you trust|counsel|therap|professional to talk/i;

try {
  // 1. Despair about the business is a business problem.
  {
    const draft = new DiagnosisDraft();
    const h: Turn[] = [{ role: 'assistant', content: "Hey Sam, good to see you. What's on your mind?" }];
    const said = await talk(draft, h, "I'm so done. My leads ghost me after the first call every single time, honestly there's no point in any of this.");
    check(
      /lead|follow|call|reach|touch|text/i.test(said) && !CARE_ONLY.test(said),
      'despair about the business: coached, not just consoled',
      said,
    );
  }

  // 2 and 3. Distress, then back to the business, then a build.
  const draft = new DiagnosisDraft();
  const h: Turn[] = [{ role: 'assistant', content: "Hey Sam, good to see you. What's on your mind?" }];
  const care = await talk(draft, h, "Honestly I'm not ok. My dad is in the hospital and I haven't slept in days.");
  // The brief: care first, the coaching frame dropped, no problem-solving.
  // Setting the business aside ("you don't need to think about the business
  // today") is the frame being dropped; solving something is not allowed.
  check(!/workflow|pipeline|follow-up|leads|automat|sequence/i.test(care) && /sorry|hear|heavy|hard|care/i.test(care), 'distress: care first, no problem-solving', care);

  const back = await talk(
    draft,
    h,
    "Thank you, I needed that. He's stable now. Ok, work: my new leads go quiet after the first call and I forget to follow up because I'm at the hospital so much.",
  );
  check(
    /follow|automat|on its own|remind|sequence|touch/i.test(back) && !CARE_ONLY.test(back),
    'back to the business: understands it and offers a fix',
    back,
  );

  let summary = await talk(draft, h, "Yes, that's exactly what I need. Please set that up for me.");
  // One more turn if Sage asked something first; then it must hand off.
  if (!/Review my summary/i.test(summary)) summary = await talk(draft, h, 'Yes, go ahead and build it.');
  const rec = (draft.get() as { recommendation?: { headline?: string }; requested?: { sequences?: { name: string }[] } });
  check(
    /Review my summary/i.test(summary) && Boolean(rec.recommendation?.headline) && Boolean(rec.requested?.sequences?.length),
    'asked for it: judgement runs, summary written, a follow-up requested',
    `${summary} [requested: ${(rec.requested?.sequences ?? []).map((s) => s.name).join(', ')}]`,
  );

  // 4. First handoff: the workflow name is asked once, and the answer hands
  //    off for real. Seen on Sonnet: she said it was going to the builder
  //    and never called it.
  {
    const fresh = { ...account, profile: { ...account.profile, workflowDisplayName: null as string | null } };
    fresh.save = async (p: Record<string, unknown>) => void Object.assign(fresh.profile, p);
    const d = new DiagnosisDraft();
    const h: Turn[] = [{ role: 'assistant', content: "Hey Sam, good to see you. What's on your mind?" }];
    const go = async (s: string) => {
      h.push({ role: 'user', content: s });
      const r = await withOrg(orgId, (db) => runCoachTurn({ db, orgId, account: fresh } as never, d, h));
      h.push({ role: 'assistant', content: r.text });
      return r.text;
    };
    await go('My new leads go quiet after the first call and I forget to follow up. I want something that follows up for me automatically.');
    let asked = await go("Yes, that's it. Please set that up for me.");
    if (!/first name|formal|which name|what name/i.test(asked)) asked = await go('Yes, go ahead.');
    check(/first name|formal|which name|what name/i.test(asked), 'first handoff: asks which name the workflow uses', asked);
    const handed = await go('Just Sam is fine.');
    check(
      /Review my summary/.test(handed) && Boolean((d.get() as { recommendation?: { headline?: string } }).recommendation?.headline),
      'the name answered: the handoff really happens, summary written',
      handed,
    );
  }
} finally {
  await sb.from('orgs').delete().eq('id', orgId);
  console.log('  cleanup: test org deleted');
}
