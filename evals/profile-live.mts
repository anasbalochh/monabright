/**
 * The agent profile against the real database: save, read, remember, read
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
const { DiagnosisDraft, accountNote } = await import('@monabright/agents');
const { coachAccount, getProfile, remember, saveProfile, seedDraft } = await import('../packages/web/server/profile.js');
const { createClient } = await import('@supabase/supabase-js');
const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const { data: org, error } = await sb.from('orgs').insert({ name: 'profile-live test' }).select('id').single();
if (error) throw error;
const orgId = (org as { id: string }).id;
const userId = randomUUID();
const check = (ok: boolean, what: string) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
};
try {
  await saveProfile(orgId, userId, { preferredName: 'Marcus', isWfg: true, contractLevel: 'SMD', statesLicensed: ['TX', 'OK'], buildingTeam: true, teamSize: 9 });
  const p = await getProfile(orgId, userId);
  check(p.preferredName === 'Marcus' && p.contractLevel === 'SMD' && p.teamSize === 9, 'sign-up profile saved and read');

  await remember(orgId, userId, 's1', Date.now() - 60000, [
    { role: 'assistant', content: 'Hey Marcus, what is on your mind?' },
    { role: 'user', content: 'My recruits keep going quiet after week two.' },
  ], { practice: { productsSold: ['IUL'] }, recommendation: { headline: 'A check-in for new recruits' } });

  const acc = await coachAccount(orgId, userId, 's2');
  check(acc.earlier.length === 1 && /recruits keep going quiet/.test(acc.earlier[0]!.turns[1]!.content), 'earlier conversation remembered');
  check(acc.handoffs[0]?.headline === 'A check-in for new recruits', 'handoff remembered');
  await acc.save({ workflowDisplayName: 'Marcus Reed' });
  check((await getProfile(orgId, userId)).workflowDisplayName === 'Marcus Reed', 'workflow display name saved');

  const draft = new DiagnosisDraft();
  await seedDraft(orgId, userId, draft);
  const d = draft.get() as { practice?: { contractLevel?: string; teamSize?: number; productsSold?: string[] } };
  check(d.practice?.contractLevel === 'SMD' && d.practice.teamSize === 9 && d.practice.productsSold?.[0] === 'IUL', 'new conversation starts with profile and earlier facts');
  check(/talked before/.test(accountNote(await coachAccount(orgId, userId, 's2'))), 'Sage is told she has talked before');

  const other = await withOrg(randomUUID(), (db) => db.selectOne('agent_profiles', { user_id: userId })).catch(() => null);
  check(other === null, 'another org cannot read it');
} finally {
  await sb.from('orgs').delete().eq('id', orgId);
  console.log('  cleanup: test org deleted');
}
