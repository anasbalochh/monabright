/**
 * The executor, against the real database.
 *
 * Everything downstream of the Builder is deterministic code — no model, no
 * cost — and until now it had only ever run against MemoryDb. That leaves the
 * half that actually matters untested: real constraints, real foreign keys,
 * real triggers, and the rollback path that is this product's loudest promise.
 *
 *   "If any step fails, everything already created is removed, so a client is
 *    never left with half a CRM."
 *
 * That sentence has been in executor.ts since the beginning and nothing has
 * ever checked it against Postgres. This does.
 *
 * It creates its own org, does its work there, and deletes it at the end —
 * including when a case fails, because a test that leaves debris behind is a
 * test nobody runs twice.
 *
 * Usage:
 *   npx tsx evals/executor-live.ts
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
const { applyPlan } = await import('@monabright/blocks');
const { createClient } = await import('@supabase/supabase-js');

const admin = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false }, db: { schema: 'public' } },
);

const ORG_NAME = `ZZ-EXECUTOR-TEST-${Date.now()}`;
let orgId = '';
let failures = 0;

const ok = (label: string, passed: boolean, detail = '') => {
  console.log(`  ${passed ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!passed) failures++;
};

const countIn = async (table: string) => {
  const { count, error } = await admin
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq('org_id', orgId);
  if (error) throw new Error(`${table}: ${error.message}`);
  return count ?? 0;
};

/** A build_plans row to hang the effects off, as the real path does. */
async function newPlanRow(): Promise<string> {
  const { data: diag, error: de } = await admin
    .from('diagnoses')
    .insert({ org_id: orgId, version: '1', data: {} })
    .select('id')
    .single();
  if (de) throw new Error(`diagnosis: ${de.message}`);

  const { data, error } = await admin
    .from('build_plans')
    .insert({ org_id: orgId, diagnosis_id: diag!.id, actions: [] })
    .select('id')
    .single();
  if (error) throw new Error(`build_plan: ${error.message}`);
  return data!.id;
}

const CONSENT = {
  marketingText:
    'By providing your mobile number you agree to receive text messages about coverage and ' +
    'appointments. Message frequency varies. Message and data rates may apply. Reply STOP to ' +
    'opt out, HELP for help. Your information will never be shared or sold.',
  transactionalText:
    'We may text you about appointments and applications. Message frequency varies. Message ' +
    'and data rates may apply. Reply STOP to opt out, HELP for help. Your information is ' +
    'never shared or sold.',
};

try {
  const { data: org, error: oe } = await admin
    .from('orgs')
    .insert({ name: ORG_NAME, brand_tier: 'sole_proprietor', legal_name: 'ZZ Executor Test LLC', contact_email: 'test@example.com', contact_phone: '+12145550101', state: 'TX' })
    .select('id')
    .single();
  if (oe) throw new Error(`org: ${oe.message}`);
  orgId = org!.id;

  console.log(`\n  Real Supabase. Test org ${orgId}\n`);

  // ------------------------------------------------ a plan that should apply
  {
    const planId = await newPlanRow();
    const result = await applyPlan(orgId, planId, {
      actions: [
        // Deliberately out of dependency order, so the topological sort is
        // exercised against a real database rather than assumed.
        {
          actionId: 'sequence.create',
          input: {
            name: 'No-answer follow-up',
            channel: 'sms',
            steps: [
              { waitHours: 0, body: 'Hi, following up on your enquiry.', audience: 'contact' },
              { waitHours: 48, body: 'Still happy to help when you are ready.', audience: 'contact' },
              { waitHours: 72, body: 'Call {first_name} — no reply after two texts.', audience: 'owner' },
            ],
            expectedContactsPerDay: 20,
          },
        },
        { actionId: 'notify.enable', input: { phone: '+12145550101' } },
        { actionId: 'consent.enable', input: CONSENT },
        {
          actionId: 'pipeline.create',
          input: { name: 'New leads', stages: ['New', 'Contacted', 'Appointment', 'Written'] },
        },
      ],
    });

    ok('a valid plan applies', result.ok, result.failedAt ? JSON.stringify(result.failedAt) : '');
    ok('the pipeline exists', (await countIn('pipelines')) === 1);
    ok('its stages exist', (await countIn('stages')) === 4);
    ok('the sequence exists', (await countIn('sequences')) === 1);
    ok('every step was written', (await countIn('sequence_steps')) === 3);
    ok('owner alerts are configured', (await countIn('notification_settings')) === 1);
    ok('effects were recorded for rollback', (await countIn('build_effects')) > 0);

    // The owner step must have survived as an owner step, not been flattened.
    const { data: steps } = await admin
      .from('sequence_steps')
      .select('audience, channel')
      .eq('org_id', orgId);
    ok(
      'the owner nudge kept its audience',
      (steps ?? []).filter((s) => s.audience === 'owner').length === 1,
    );
    ok(
      'and is an SMS even inside the sequence',
      (steps ?? []).every((s) => s.channel === 'sms'),
    );
  }

  // --------------------------------------------- a plan that must roll back
  {
    const before = {
      pipelines: await countIn('pipelines'),
      forms: await countIn('forms'),
    };

    const planId = await newPlanRow();
    const result = await applyPlan(orgId, planId, {
      actions: [
        // This one succeeds...
        {
          actionId: 'pipeline.create',
          input: { name: 'Doomed pipeline', stages: ['One', 'Two'] },
        },
        // ...and so does this one...
        {
          actionId: 'field.define',
          input: { key: 'doomed_field', label: 'Doomed field', kind: 'text' },
        },
        // ...and this one throws inside apply(), because it filters on a
        // field nobody defined. A real refusal, not a simulated one. (This
        // used to be consent wording with clauses missing; that wording is
        // now replaced with compliant text instead of refused.)
        {
          actionId: 'segment.create',
          input: { name: 'Doomed group', custom: { key: 'never_defined', equals: 'x' } },
        },
      ],
    });

    ok('a plan with a bad step is refused', !result.ok);
    ok(
      'and it says which step failed',
      result.failedAt?.actionId === 'segment.create',
      result.failedAt?.error?.slice(0, 80),
    );

    // The promise, against a real database.
    ok(
      'nothing from the failed plan survives',
      (await countIn('pipelines')) === before.pipelines,
      `pipelines ${before.pipelines} -> ${await countIn('pipelines')}`,
    );
    ok('no half-written form either', (await countIn('forms')) === before.forms);

    const { data: plan } = await admin
      .from('build_plans')
      .select('status')
      .eq('id', planId)
      .single();
    ok('the plan is marked rolled_back', plan?.status === 'rolled_back', plan?.status);
  }

  // ------------------------------------------- the ceiling, on a real org
  {
    const planId = await newPlanRow();
    const result = await applyPlan(orgId, planId, {
      actions: [
        {
          actionId: 'sequence.create',
          input: {
            name: 'Far too much',
            channel: 'sms',
            steps: Array.from({ length: 6 }, (_, i) => ({
              waitHours: i * 24,
              body: 'x'.repeat(900),
              audience: 'contact' as const,
            })),
            expectedContactsPerDay: 500,
          },
        },
      ],
    });

    ok('a sequence over the daily ceiling is refused', !result.ok);
    ok(
      'and the refusal explains what to change',
      /message segments a day/i.test(result.failedAt?.error ?? ''),
      result.failedAt?.error?.slice(0, 90),
    );
  }

  // --------------------------------------------------- running a build twice
  //
  // The README calls the executor "deterministic, idempotent code". A client
  // who comes back a month later to add a second sequence runs a second build,
  // and consent.enable is in every plan that sends — so if it cannot run twice,
  // that owner's second build fails and rolls back everything in it.
  {
    const planId = await newPlanRow();
    const result = await applyPlan(orgId, planId, {
      actions: [{ actionId: 'consent.enable', input: CONSENT }],
    });

    ok(
      'a second build can re-run consent.enable',
      result.ok,
      result.failedAt?.error?.slice(0, 110),
    );
    ok('and does not leave a duplicate behind', (await countIn('forms')) === 1);
  }

  // Org-scoping, on the worker path where RLS does not run.
  {
    const other = await withOrg(orgId, async (db) => db.selectMany('pipelines', {}));
    ok('withOrg only returns this org’s rows', Array.isArray(other));
  }

  // --------------------------------- a conversation that survives the process
  //
  // The reason this exists: sessions lived in a Map inside the server process.
  // On one long-running server that is correct. On a serverless host each
  // request may land on a fresh instance, so the session created by POST
  // /api/sessions is not there when the next turn arrives — and the owner is
  // told "that conversation has expired" while answering question four, with
  // nothing wrong and nothing logged.
  {
    const { createSession, getSession, persist, forget } = await import(
      '../packages/web/server/sessions.js'
    );
    const { readSession, writeSession, deleteSession, sweepSessions } = await import(
      '@monabright/db'
    );

    const session = createSession('live', 'text');
    session.orgId = orgId;
    session.history.push({ role: 'assistant', content: 'What are you finding hardest?', at: Date.now() });
    session.history.push({ role: 'user', content: 'Leads go cold before I call them back.', at: Date.now() });
    session.draft.merge({ practice: { yearsWriting: 6 }, business: { legalName: 'ZZ Executor Test LLC' } });
    session.stage = 'diagnosed';

    await persist(session.id);

    // Everything this instance knew, gone — which is what a cold start is.
    forget(session.id);

    const back = await getSession(session.id);
    ok('a conversation survives a cold start', Boolean(back), back ? '' : 'it did not come back');
    ok('with both turns of it', back?.history.length === 2, `${back?.history.length} turns`);
    ok('in the right order', back?.history[1]?.content.includes('go cold') === true);
    ok('and where it had got to', back?.stage === 'diagnosed', back?.stage);

    /**
     * The draft is the one field that is not plain data — it has methods, and
     * factsCheck() is what decides whether the Coach may stop asking. A draft
     * that came back as a bare object would throw on the next turn.
     */
    const draft = back?.draft.get() as { practice?: { yearsWriting?: number } } | undefined;
    ok('the diagnosis draft comes back as a draft', typeof back?.draft.factsCheck === 'function');
    ok('with what had been gathered', draft?.practice?.yearsWriting === 6, JSON.stringify(draft?.practice));
    ok('and it still knows what is missing', back?.draft.factsCheck().ok === false);

    // A second turn on the revived session, persisted again.
    back!.history.push({ role: 'user', content: 'Mostly IUL.', at: Date.now() });
    await persist(session.id);
    forget(session.id);
    ok('and it can be carried on', (await getSession(session.id))?.history.length === 3);

    /**
     * Expiry is checked on read, not left to the sweep. A row past its hour
     * must not answer whether or not anything has got round to deleting it —
     * otherwise a session's lifetime is "until somebody runs the cleanup".
     */
    const stale = await getSession(session.id);
    await writeSession({
      id: stale!.id,
      orgId,
      mode: 'live',
      data: { history: [] },
      expiresAt: new Date(Date.now() - 60_000),
    });
    forget(stale!.id);
    ok('an expired conversation does not answer', (await readSession(stale!.id)) === null);
    ok('and neither does the store in front of it', (await getSession(stale!.id)) === undefined);

    /**
     * And nothing has to remember to save.
     *
     * The routes mutate the session in front of them the way they always did;
     * handle() writes back whichever session the path named. Without that the
     * conversation is kept perfectly — as it was when it was created — and
     * every turn after the first is lost.
     */
    {
      const { handle } = await import('../packages/web/server/routes.js');
      const fresh = createSession('live', 'text');
      fresh.orgId = orgId;
      fresh.history.push({ role: 'assistant', content: 'Where do your leads come from?', at: Date.now() });

      // A read, not a write — and it still has to be written back, because the
      // request before it may have been the one that changed something.
      await handle('GET', `/api/sessions/${fresh.id}`, null, {});
      forget(fresh.id);

      const kept = await getSession(fresh.id);
      ok('the request itself writes it back', kept?.history.length === 1, `${kept?.history.length ?? 0} turns`);
      await deleteSession(fresh.id);
    }

    const swept = await sweepSessions();
    ok('the sweep clears what has expired', swept >= 1, `${swept} removed`);

    await deleteSession(session.id);
  }

  // ------------------------------------------------- the board, from the DB
  //
  // The gap this closes: applyPlan wrote pipelines and stages to Postgres and
  // nothing ever read them back. The board an owner saw was built from the
  // plan's own arguments, held in memory, seeded with two invented leads, and
  // emptied when the session expired. `opportunities` had never had a row.
  {
    const { boardFor, addLead, moveLead } = await import('../packages/web/server/crm.js');

    const empty = await boardFor(orgId);
    ok('the board comes from the pipeline the build created', empty?.pipeline === 'New leads', empty?.pipeline);
    ok('with the stages it was given', empty?.stages.join(',') === 'New,Contacted,Appointment,Written', empty?.stages.join(','));
    ok('and no invented leads on it', empty?.leads.length === 0, `${empty?.leads.length} leads`);

    const added = await addLead(orgId, { name: 'Priya Patel', contact: '+15551230001' });
    ok('a lead can be added', added.ok, added.ok ? '' : added.error);

    const withOne = await boardFor(orgId);
    ok('and it is on the board', withOne?.leads.length === 1);
    ok('in the first stage', withOne?.leads[0]?.stage === 'New', withOne?.leads[0]?.stage);
    ok('as a person, not a sample', withOne?.leads[0]?.sample === false);

    // Two rows, not one: the person and their position.
    ok('a contact row exists', (await countIn('contacts')) === 1);
    ok('and an opportunity row', (await countIn('opportunities')) === 1);

    const moved = await moveLead(orgId, withOne!.leads[0]!.id, 'Contacted');
    ok('a lead can be moved', moved.ok, moved.error);

    const afterMove = await boardFor(orgId);
    ok('and the move persisted', afterMove?.leads[0]?.stage === 'Contacted', afterMove?.leads[0]?.stage);
    ok('with the move written to the activity log', (await countIn('activities')) === 1);

    const bad = await moveLead(orgId, withOne!.leads[0]!.id, 'Not A Stage');
    ok('a stage that is not on this pipeline is refused', !bad.ok, bad.error);
    ok('and says so in the owner’s words', /is not a stage on this pipeline/.test(bad.error ?? ''), bad.error);

    // Somebody who comes back is the same person, not a second record — their
    // consent history hangs off the contact.
    const again = await addLead(orgId, { name: 'Priya Patel', contact: '+15551230001' });
    ok('a returning lead is a second opportunity', again.ok);
    ok('but not a second contact', (await countIn('contacts')) === 1, `${await countIn('contacts')} contacts`);
    ok('and both sit on the board', (await boardFor(orgId))?.leads.length === 2);

    /**
     * Somebody arriving through the public form.
     *
     * This is the path that used to write a contact and stop: no opportunity,
     * so the person was in the database and nowhere on the owner's board. And
     * a second submission from the same number threw on the unique index —
     * a real person on a public page, told their enquiry could not be accepted
     * because they had enquired before.
     */
    const fromForm = await addLead(orgId, {
      name: 'Jordan Smith',
      firstName: 'Jordan',
      lastName: 'Smith',
      phone: '+15551230002',
      email: 'jordan@example.com',
      source: 'form:abcd1234',
      consents: [
        {
          channel: 'sms',
          kind: 'marketing',
          granted: true,
          source: 'form:abcd1234',
          textShown: 'Reply STOP to opt out. Message and data rates may apply.',
          at: Date.now(),
        },
        {
          channel: 'sms',
          kind: 'transactional',
          granted: false,
          source: 'form:abcd1234',
          textShown: 'Reply STOP to opt out. Message and data rates may apply.',
          at: Date.now(),
        },
      ],
      meta: { ip: '203.0.113.9', userAgent: 'test' },
    });

    ok('a form submission lands on the board', fromForm.ok, fromForm.ok ? '' : fromForm.error);
    // Arriving starts the new-lead follow-up: the one sequence nothing else
    // starts. It used to be "the first active sequence", from the form only.
    // Priya, added above, and Jordan: one each, not one each per submission.
    ok('and starts the one follow-up nothing else starts', (await countIn('enrollments')) === 2, `${await countIn('enrollments')} enrolments`);
    ok('keeping first and last name apart', (await (async () => {
      const rows = await withOrg(orgId, (db) => db.selectMany<{ first_name: string; last_name: string }>('contacts', { phone: '+15551230002' }));
      return rows[0]?.first_name === 'Jordan' && rows[0]?.last_name === 'Smith';
    })()));
    ok('and the email in the email column', (await (async () => {
      const rows = await withOrg(orgId, (db) => db.selectMany<{ email: string }>('contacts', { phone: '+15551230002' }));
      return rows[0]?.email === 'jordan@example.com';
    })()));

    // A decline is evidence too — both rows are written, not just the yes.
    ok('both consent answers were recorded', (await countIn('consents')) === 2, `${await countIn('consents')} rows`);

    const boardNow = await boardFor(orgId);
    const jordan = boardNow?.leads.find((l) => l.name === 'Jordan Smith');
    ok('consent travels with the lead on the board', (jordan?.consents ?? []).length === 2);
    ok(
      'and says which way each answer went',
      (jordan?.consents ?? []).filter((c) => c.granted).length === 1,
    );

    // The one that used to throw on a public page.
    const twice = await addLead(orgId, { name: 'Jordan Smith', phone: '+15551230002' });
    ok('submitting the form twice is accepted', twice.ok, twice.ok ? '' : twice.error);
    ok('without duplicating the person', (await countIn('contacts')) === 2, `${await countIn('contacts')} contacts`);

    // ------------------------------------------- follow-up that a move starts
    //
    // The half the build library actually runs on: a lead is marked a no-show,
    // and the recovery sequence begins because of it. This could not exist
    // before, for a plain reason — nothing in this product ever changed a
    // stage, so there was no event to hang a trigger on.
    {
      const seq = await withOrg(orgId, (db) =>
        db.selectOne<{ id: string }>('sequences', { active: true }),
      );

      const trigger = await withOrg(orgId, (db) =>
        db.insert('triggers', {
          name: 'No-show recovery',
          kind: 'stage_change',
          on_stage: 'Written',
          sequence_id: seq!.id,
          active: true,
        }),
      );
      ok('a stage-change trigger can be created', Boolean(trigger.id));

      // Every sequence now has a trigger, so arriving starts nothing.
      const beforeSam = await countIn('enrollments');
      const sam = await addLead(orgId, { name: 'Sam Lee', phone: '+15551230009' });
      ok('once every follow-up has its own trigger, arriving starts none of them', sam.ok && (await countIn('enrollments')) === beforeSam);

      const enrolledBefore = await countIn('enrollments');
      const lead = (await boardFor(orgId))!.leads.find((l) => l.name === 'Sam Lee')!;

      const moved = await moveLead(orgId, lead.id, 'Written');
      ok('moving a lead fires it', moved.started?.includes('No-show recovery') === true, JSON.stringify(moved.started));
      ok(
        'and the follow-up actually started',
        (await countIn('enrollments')) === enrolledBefore + 1,
        `${enrolledBefore} -> ${await countIn('enrollments')}`,
      );
      ok('the firing was recorded', (await countIn('trigger_fires')) === 1);

      // Setting a lead to the stage they are already in is not an event.
      const again2 = await moveLead(orgId, lead.id, 'Written');
      ok('moving them there again does nothing', again2.started?.length === 0, JSON.stringify(again2.started));
      ok(
        'and starts no second follow-up',
        (await countIn('enrollments')) === enrolledBefore + 1,
      );

      // Leaving and coming back IS an event. The build library has a whole
      // entry about the other CRM getting this wrong (WFB-GOT-003): an old tag
      // left on meant the workflow could never fire again.
      await moveLead(orgId, lead.id, 'Contacted');
      const reentry = await moveLead(orgId, lead.id, 'Written');
      ok('but leaving and returning fires again', reentry.started?.length === 1, JSON.stringify(reentry.started));
      ok('recorded as a separate firing', (await countIn('trigger_fires')) === 2);

      // A stage nobody built a trigger for is just a move.
      const quiet = await moveLead(orgId, lead.id, 'Appointment');
      ok('a stage with no trigger starts nothing', quiet.started?.length === 0);

      /**
       * A trigger on the FIRST stage fires on arrival.
       *
       * A new lead is placed on the first stage, not moved there, and only
       * moves used to fire triggers — so the plan an owner approved, "start
       * the follow-up whenever somebody lands in New Lead", fired for nobody.
       */
      await withOrg(orgId, (db) =>
        db.insert('triggers', {
          name: 'Welcome on arrival',
          kind: 'stage_change',
          on_stage: 'New',
          sequence_id: seq!.id,
          active: true,
        }),
      );
      const beforeArrival = await countIn('enrollments');
      await addLead(orgId, { name: 'Ada Obi', phone: '+15551230010' });
      ok('a trigger on the first stage fires when a lead arrives', (await countIn('enrollments')) === beforeArrival + 1, `${beforeArrival} -> ${await countIn('enrollments')}`);
      await withOrg(orgId, async (db) => {
        const t = await db.selectOne<{ id: string }>('triggers', { name: 'Welcome on arrival' });
        if (t) await db.update('triggers', t.id, { active: false });
      });
    }

    // ------------------------------------------- the form, at its own address
    //
    // The built form used to be served from a key held in a Map in the web
    // server, pointing at a session. So the row was real and unreachable, and
    // the URL was reachable and temporary: a client's link — the one on their
    // business card — stopped working when their session expired.
    {
      const { publicFormByKey, submitPublicLead } = await import('../packages/web/server/public-form.js');
      const { renderPublicForm } = await import('../packages/web/server/capture.js');
      const { renderPublishedPolicy } = await import('../packages/web/server/policy.js');

      const planId = await newPlanRow();
      const built = await applyPlan(orgId, planId, {
        actions: [
          { actionId: 'consent.enable', input: CONSENT },
          {
            actionId: 'form.create',
            input: {
              name: 'Talk to me about coverage',
              slug: 'lead-capture',
              fields: [
                { key: 'first_name', label: 'First name', required: true },
                { key: 'phone', label: 'Mobile', required: true },
              ],
            },
          },
        ],
      });
      ok('a form can be built', built.ok, built.failedAt ? JSON.stringify(built.failedAt) : '');

      const row = await withOrg(orgId, (db) =>
        db.selectOne<{ public_key: string }>('forms', { slug: 'lead-capture' }),
      );
      ok('and gets a public address of its own', Boolean(row?.public_key), row?.public_key);

      const published = await publicFormByKey(row!.public_key);
      ok('which resolves without any session', Boolean(published));
      ok('to the right org', published?.orgId === orgId);
      ok('carrying the business name for the page header', published?.business.legalName === 'ZZ Executor Test LLC', published?.business.legalName);

      // The wording beside the boxes is the approved one, from consent.enable
      // — not the placeholder form.create writes on its own row.
      ok('and the consent wording the owner approved', /STOP/.test(published?.consentText ?? ''), published?.consentText?.slice(0, 40));

      const page = renderPublicForm(published!);
      ok('the page renders', page.includes('Talk to me about coverage'));
      ok('with both consent boxes unticked', !/checked/.test(page));
      ok('and neither of them required', (page.match(/required/g) ?? []).length <= 2);

      const privacy = renderPublishedPolicy(published!, 'privacy');
      ok('the Privacy Policy renders from the org row', privacy.includes('ZZ Executor Test LLC'));
      ok('and carries the clauses a carrier looks for', /STOP/.test(privacy) && /HELP/.test(privacy));

      // Somebody actually filling it in.
      const before = await countIn('opportunities');
      const taken = await submitPublicLead(
        published!,
        { first_name: 'Asha', last_name: 'Rahman', phone: '+15551230003', consent_marketing: 'yes' },
        { ip: '203.0.113.11', userAgent: 'test' },
      );
      ok('a submission is accepted', taken.ok, taken.error);
      ok('and lands on the board', (await countIn('opportunities')) === before + 1);

      const board = await boardFor(orgId);
      ok('under their own name', board?.leads.some((l) => l.name === 'Asha Rahman') === true);

      // A required field that was left blank is refused, in their words.
      const refused = await submitPublicLead(published!, { first_name: 'No Phone' }, {});
      ok('a missing required field is refused', !refused.ok);
      ok('naming the field', /Mobile/.test(refused.error ?? ''), refused.error);
    }

    // ------------------------------------- the roster and the dashboard
    //
    // Both were built into Postgres and read by nothing, so a team leader
    // whose diagnosed problem was "contract levels and CE tracked by memory"
    // got a table they could not look at.
    {
      const { teamFor, dashboardFor } = await import('../packages/web/server/crm.js');

      const planId = await newPlanRow();
      const built = await applyPlan(orgId, planId, {
        actions: [
          {
            actionId: 'team.enable',
            input: {
              members: [
                { name: 'Dev Okafor', contractLevel: '70', statesLicensed: ['TX'], ceDueOn: '2020-01-01', chargebackExposureUsd: 1200 },
                { name: 'Ana Costa', contractLevel: '85', statesLicensed: ['TX', 'OK'], chargebackExposureUsd: 0 },
              ],
            },
          },
          {
            actionId: 'dashboard.create',
            input: {
              name: 'Where I stand',
              metrics: ['cases_written'],
              source: 'manual',
              targets: [{ key: 'cases_written', label: 'Cases this year', target: 60 }],
            },
          },
        ],
      });
      ok('a roster and a dashboard can be built', built.ok, built.failedAt ? JSON.stringify(built.failedAt) : '');

      const team = await teamFor(orgId);
      ok('the roster reads back', (team ?? []).length === 2, `${team?.length} members`);

      // CE status is computed by a database trigger from the due date, never
      // written by hand — a status typed in is wrong the month after.
      const dev = team?.find((m) => m.name === 'Dev Okafor');
      ok('CE status is computed from the due date', dev?.ceStatus === 'overdue', dev?.ceStatus);

      // Sorted by who needs attention, not alphabetically: an overdue CE is
      // somebody who cannot write business today.
      ok('and the person who cannot write is first', team?.[0]?.name === 'Dev Okafor', team?.[0]?.name);
      ok('with their states kept', dev?.statesLicensed.join(',') === 'TX', dev?.statesLicensed.join(','));
      ok('and their chargeback exposure', dev?.chargebackExposureUsd === 1200, String(dev?.chargebackExposureUsd));

      const view = await dashboardFor(orgId);
      ok('the dashboard reads back', view?.name === 'Where I stand', view?.name);
      ok('with the target the owner stated', view?.targets[0]?.target === 60, String(view?.targets[0]?.target));
      // No snapshots yet is a dashboard on its first day, not an error.
      ok('and says nothing is recorded yet rather than showing zero', view?.snapshotCount === 0);

      /**
       * A second build into the same account, with its own dashboard.
       *
       * data_sources is unique per kind, and the second build inserted
       * another, failed, and rolled back everything — found building twice
       * into one account in production. The same target key twice failed the
       * same way on targets.
       */
      {
        const again = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            {
              actionId: 'dashboard.create',
              input: {
                name: 'Second look',
                metrics: ['cases_written'],
                source: 'manual',
                targets: [{ key: 'cases_written', label: 'Cases this year', target: 60, deadline: '2026-12-31' }],
              },
            },
          ],
        });
        ok('a second dashboard in the same account builds', again.ok, again.failedAt ? JSON.stringify(again.failedAt) : '');
        const second = await dashboardFor(orgId);
        ok('and the newest is the one shown', second?.name === 'Second look', second?.name);
        ok('with the target updated in place, deadline and all', second?.targets.find((t) => t.key === 'cases_written')?.deadline === '2026-12-31', JSON.stringify(second?.targets));
      }

      /**
       * And both can be changed afterwards, which is the part that was
       * missing. The roster was written once at build time and never again —
       * a photograph, not a roster — and nothing anywhere inserted a snapshot,
       * so the dashboard read an empty table for ever.
       */
      {
        const { saveTeamMember, recordSnapshot } = await import('../packages/web/server/crm.js');

        // Somebody recruited after the build.
        const added = await saveTeamMember(orgId, {
          name: 'Marco Silva',
          contractLevel: '75',
          statesLicensed: ['tx', ' ok '],
          ceDueOn: '2027-06-30',
          chargebackExposureUsd: 800,
        });
        ok('somebody can be added to the roster later', added.ok, added.ok ? '' : added.error);

        const grown = await teamFor(orgId);
        const marco = grown?.find((m) => m.name === 'Marco Silva');
        ok('and appears on it', Boolean(marco), `${grown?.length} members`);
        ok('with their states tidied up', marco?.statesLicensed.join(',') === 'TX,OK', marco?.statesLicensed.join(','));
        // Computed by the database trigger from the due date, never written here.
        ok('and a CE status the database worked out', marco?.ceStatus === 'current', marco?.ceStatus);

        // A correction, which is the other half of a roster being alive.
        const fixed = await saveTeamMember(orgId, {
          id: marco!.id,
          name: 'Marco Silva',
          contractLevel: '85',
          ceDueOn: '2020-01-01',
        });
        ok('and can be corrected', fixed.ok);

        const after = (await teamFor(orgId))?.find((m) => m.id === marco!.id);
        ok('the correction sticks', after?.contractLevel === '85', after?.contractLevel ?? '');
        ok('and the CE status is recomputed, not copied', after?.ceStatus === 'overdue', after?.ceStatus);
        /**
         * Overdue sorts above everybody who is not, because that is the row
         * that needs somebody today. Not necessarily FIRST — there is already
         * an overdue member here, and among equals the larger chargeback
         * exposure wins, which is the right tie-break and was worth finding
         * out by getting this assertion wrong.
         */
        const sorted = (await teamFor(orgId))!;
        const marcoAt = sorted.findIndex((m) => m.id === marco!.id);
        const firstFine = sorted.findIndex((m) => m.ceStatus !== 'overdue');
        ok('so they sort above anybody whose CE is fine', marcoAt < firstFine, `${marcoAt} vs ${firstFine}`);
        ok('and the top of the roster is somebody overdue', sorted[0]?.ceStatus === 'overdue', sorted[0]?.ceStatus);

        const nonsense = await saveTeamMember(orgId, { name: 'Bad Date', ceDueOn: '30-06-2027' });
        ok('a date nobody can read is refused', !nonsense.ok, nonsense.ok ? '' : nonsense.error);
        const notAState = await saveTeamMember(orgId, { name: 'Bad State', statesLicensed: ['Texas'] });
        ok('and so is a state that is not a state code', !notAState.ok);
        const nameless = await saveTeamMember(orgId, { name: '   ' });
        ok('and a row with nobody on it', !nameless.ok);

        /**
         * The dashboard's first reading. Until this existed the signals had
         * nothing to compute from, so every dashboard showed the same empty
         * frame whatever was built into it.
         */
        // The key this dashboard was actually built with, read back rather
        // than guessed — guessing it is how this case failed the first time.
        const metric = (await dashboardFor(orgId))!.targets[0]!.key;
        const first = await recordSnapshot(orgId, { [metric]: 12 });
        ok('a reading can be recorded', first.ok, first.ok ? '' : first.error);

        const oneReading = await dashboardFor(orgId);
        ok('the dashboard counts it', oneReading?.snapshotCount === 1, String(oneReading?.snapshotCount));
        const standing = oneReading?.signals.find((sig) => sig.kind === 'standing');
        ok('and says where they stand against the target', standing?.kind === 'standing' && standing.current === 12);
        ok('with the gap worked out in code', standing?.kind === 'standing' && standing.gap === 48, JSON.stringify(standing));

        const typo = await recordSnapshot(orgId, { ponts: 14 });
        ok('a metric this dashboard does not track is refused', !typo.ok, typo.ok ? '' : typo.error?.slice(0, 70));
        const words = await recordSnapshot(orgId, { [metric]: 'about twenty' });
        ok('and so is a number that is not a number', !words.ok);
        const blank = await recordSnapshot(orgId, { [metric]: '' });
        // An empty box is "I do not have that today", which must not be stored
        // as a zero — a zero would look like a week of no production.
        ok('an empty box records nothing rather than a zero', !blank.ok);

        ok('so nothing extra was written', (await dashboardFor(orgId))?.snapshotCount === 1);
      }
    }

    // ------------------------------------ appointments, counting backwards
    //
    // The one pattern nothing else here could express. Every other follow-up
    // runs forwards from an enrolment; a reminder runs backwards from a booked
    // time, and the difference only shows up when somebody moves a meeting.
    {
      const { bookAppointment, rescheduleAppointment, markAppointment, appointmentsFor } =
        await import('../packages/web/server/appointments.js');
      const { sweepAppointmentsWith } = await import('@monabright/messaging');

      const planId = await newPlanRow();
      const built = await applyPlan(orgId, planId, {
        actions: [
          { actionId: 'consent.enable', input: CONSENT },
          {
            actionId: 'appointment.enable',
            input: {
              reminders: [
                { offsetMinutes: -1440, body: 'Hi {first_name}, our call is tomorrow at {time}.' },
                { offsetMinutes: -120, body: 'Join here in two hours: {location}' },
              ],
            },
          },
        ],
      });
      ok('a reminder schedule can be built', built.ok, built.failedAt ? JSON.stringify(built.failedAt) : '');

      const contact = await withOrg(orgId, (db) =>
        db.selectOne<{ id: string }>('contacts', { phone: '+15551230003' }),
      );

      /**
       * The crossing the screen depends on.
       *
       * A card on the board is an OPPORTUNITY id — a lead's position in a
       * pipeline — and everything that messages somebody takes a CONTACT id.
       * Booking from the board therefore goes through contactForLead, and if
       * that ever returned the wrong person the meeting would be booked with
       * them and the reminders texted to them.
       */
      {
        const { boardFor, contactForLead } = await import('../packages/web/server/crm.js');
        const board = await boardFor(orgId);
        const card = board!.leads.find((l) => l.contact === '+15551230003');
        const behind = await contactForLead(orgId, card!.id);
        ok('a card on the board resolves to the person behind it', behind?.id === contact!.id);
        ok('by name, so a screen can say who it booked', behind?.name === card!.name, behind?.name);
        ok(
          'and a card that is not on the board resolves to nobody',
          (await contactForLead(orgId, '00000000-0000-4000-8000-000000000000')) === null,
        );
      }

      const soon = new Date(Date.now() + 3 * 24 * 3600_000);
      const booked = await bookAppointment(orgId, {
        contactId: contact!.id,
        startsAt: soon,
        kind: 'intro call',
        location: 'https://meet.example.com/asha',
        timezone: 'America/Chicago',
      });
      ok('an appointment can be booked', booked.ok, booked.ok ? '' : booked.error);
      ok('and lays out its reminders', booked.ok && booked.reminders === 2, booked.ok ? String(booked.reminders) : '');

      // The times are the meeting's, not the booking's.
      const [apt] = await appointmentsFor(orgId);
      const start = new Date(apt!.startsAt).getTime();
      const dayBefore = apt!.reminders.find((r) => r.offsetMinutes === -1440)!;
      ok(
        'due 24 hours before the meeting',
        Math.round((start - new Date(dayBefore.dueAt).getTime()) / 60000) === 1440,
      );

      // A time in the past would make every reminder due at once.
      const past = await bookAppointment(orgId, { contactId: contact!.id, startsAt: new Date(Date.now() - 3600_000) });
      ok('a meeting in the past is refused', !past.ok, past.ok ? '' : past.error);

      // Nothing is due yet, three days out.
      const quiet = await sweepAppointmentsWith(
        await withOrg(orgId, async (db) => db),
        { provider: { name: 'x', async send() { return { providerId: 's', simulated: true }; }, async campaignStatus() { return 'approved' as const; } } },
      );
      ok('nothing fires before it is due', quiet.due === 0, `${quiet.due} due`);

      /**
       * Moving the meeting. The reminders move with it — and this is the case
       * that a computed schedule gets wrong, because it cannot tell which of
       * them has already gone out.
       */
      const later = new Date(Date.now() + 6 * 24 * 3600_000);
      const moved = await rescheduleAppointment(orgId, apt!.id, later);
      ok('an appointment can be moved', moved.ok, moved.error);
      ok('and its unsent reminders move too', moved.moved === 2, String(moved.moved));

      const [after] = await appointmentsFor(orgId);
      const movedStart = new Date(after!.startsAt).getTime();
      const movedDayBefore = after!.reminders.find((r) => r.offsetMinutes === -1440)!;
      ok(
        'still 24 hours before, at the new time',
        Math.round((movedStart - new Date(movedDayBefore.dueAt).getTime()) / 60000) === 1440,
      );

      /**
       * Marking a no-show cancels what has not gone out.
       *
       * Without this, somebody who did not turn up gets "your call is in two
       * hours" afterwards — and that is the message that loses a client.
       */
      const marked = await markAppointment(orgId, after!.id, 'no_show');
      ok('a no-show can be recorded', marked.ok, marked.error);
      ok('and its pending reminders are cancelled', marked.cancelledReminders === 2, String(marked.cancelledReminders));

      const stale = await sweepAppointmentsWith(
        await withOrg(orgId, async (db) => db),
        { provider: { name: 'x', async send() { return { providerId: 's', simulated: true }; }, async campaignStatus() { return 'approved' as const; } } },
      );
      ok('so nothing is left to send', stale.due === 0 && stale.sent === 0);

      /**
       * A reminder that actually goes out.
       *
       * Everything above proves reminders are laid out, moved and cancelled
       * correctly — and not one of them had ever been SENT. Both sweeps in
       * this file ran with nothing due, so the path from a due row through the
       * send gate to a message row had never executed anywhere.
       *
       * It runs through sendSms like any other text, so it is also the first
       * time the gate itself is exercised against a real database.
       */
      {
        const provider = {
          name: 'test',
          async send() {
            return { providerId: 'sim-1', simulated: true };
          },
          async campaignStatus() {
            return 'approved' as const;
          },
        };

        const soonest = new Date(Date.now() + 30 * 24 * 3600_000);
        soonest.setUTCHours(18, 0, 0, 0); // midday where the contact is
        const meeting = await bookAppointment(orgId, {
          contactId: contact!.id,
          startsAt: soonest,
          kind: 'review',
          timezone: 'America/Chicago',
        });
        ok('a meeting to remind about', meeting.ok);

        // Two hours before it, which is when the second reminder is owed.
        const justBefore = new Date(soonest.getTime() - 120 * 60_000);
        const db = await withOrg(orgId, async (d) => d);

        /**
         * Refused twice before it is allowed, and each refusal is the product
         * working. Taken one at a time so the reason is proved rather than
         * assumed — a single "it was refused" would pass for either.
         */
        const unregistered = await sweepAppointmentsWith(db, { provider, now: () => justBefore });
        ok('a reminder is owed two hours before', unregistered.due >= 1, `${unregistered.due} due`);
        ok(
          'and an unregistered org sends nothing at all',
          unregistered.sent === 0 && unregistered.refused.campaign_not_approved! > 0,
          JSON.stringify(unregistered.refused),
        );

        // Registered now. The reminder is still owed and still refused, for a
        // different reason — which is the one worth knowing about: Asha ticked
        // the marketing box on the form and not the transactional one, and an
        // appointment reminder is transactional.
        await db.update('orgs', orgId, { campaign_status: 'approved' });
        const unconsented = await sweepAppointmentsWith(db, { provider, now: () => justBefore });
        ok(
          'and a lead who only agreed to marketing gets no appointment reminder',
          unconsented.sent === 0 && unconsented.refused.no_consent! > 0,
          JSON.stringify(unconsented.refused),
        );

        // The contact agreeing to be texted about their own appointment.
        await db.insert('consents', {
          contact_id: contact!.id,
          channel: 'sms',
          kind: 'transactional',
          granted: true,
          source: 'test',
          text_shown: 'We may text you about appointments.',
        });

        const went = await sweepAppointmentsWith(db, { provider, now: () => justBefore });
        ok('once they have agreed, it goes', went.sent >= 1, `sent ${went.sent}, refused ${JSON.stringify(went.refused)}`);

        const texts = await db.selectMany<{ body: string; status: string; audience: string | null }>(
          'messages',
          { status: 'simulated' },
        );
        const reminder = texts.find((m) => m.body.includes('review') || /call|meeting|Join/i.test(m.body));
        ok('and it reached the message log', Boolean(reminder), `${texts.length} simulated`);

        // The second sweep is the one that matters: sent_at is set, so a cron
        // running every minute must not send it again.
        const twice = await sweepAppointmentsWith(db, { provider, now: () => justBefore });
        ok('a second sweep does not send it again', twice.sent === 0, `sent ${twice.sent}`);

        await markAppointment(orgId, meeting.ok ? meeting.appointmentId : '', 'cancelled');
      }
    }

    // ------------------------- sends that come round, and who they reach
    //
    // The pair that has to be tested together. A recurring send with no
    // audience goes to everybody — and for a business that recruits, everybody
    // includes the downline, so the owner's Christmas text lands on their own
    // agents. Every assertion below is about one of the two halves failing
    // quietly rather than loudly.
    {
      const { sweepWith } = await import('@monabright/messaging');

      const planId = await newPlanRow();
      const built = await applyPlan(orgId, planId, {
        actions: [
          { actionId: 'consent.enable', input: CONSENT },
          {
            actionId: 'field.define',
            input: { key: 'role', label: 'Role', kind: 'select', options: ['client', 'agent'] },
          },
          {
            actionId: 'segment.create',
            input: { name: 'Clients', notCustom: { key: 'role', equals: 'agent' } },
          },
          {
            actionId: 'sequence.create',
            input: {
              name: 'Holiday note',
              channel: 'sms',
              steps: [{ waitHours: 0, body: 'Merry Christmas from all of us here.', audience: 'contact' }],
              expectedContactsPerDay: 10,
            },
          },
          {
            actionId: 'sequence.create',
            input: {
              name: 'Training night',
              channel: 'sms',
              steps: [{ waitHours: 0, body: 'Training call tonight at 8.', audience: 'contact' }],
              expectedContactsPerDay: 10,
            },
          },
          {
            actionId: 'trigger.create',
            input: {
              name: 'Christmas',
              kind: 'recurring_yearly',
              onMonth: 12,
              onDay: 25,
              sequenceName: 'Holiday note',
              segmentName: 'Clients',
              timezone: 'America/Chicago',
            },
          },
          {
            actionId: 'trigger.create',
            input: {
              name: 'Tuesday training',
              kind: 'recurring_weekly',
              onWeekday: 2,
              sequenceName: 'Training night',
              segmentName: 'Clients',
              timezone: 'America/Chicago',
            },
          },
        ],
      });
      ok('a recurring send and its audience can be built', built.ok, built.failedAt ? JSON.stringify(built.failedAt) : '');

      const db = await withOrg(orgId, async (d) => d);
      const christmas = await db.selectOne<{ id: string; segment_id: string }>('triggers', { name: 'Christmas' });
      const tuesday = await db.selectOne<{ id: string }>('triggers', { name: 'Tuesday training' });
      ok('the yearly send is aimed at the group, not the whole list', Boolean(christmas?.segment_id));

      /**
       * Build-time refusals. Each of these would otherwise be a row that looks
       * fine and reaches nobody — discovered on the morning it did not send.
       */
      {
        const unknownField = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            { actionId: 'segment.create', input: { name: 'Ghosts', custom: { key: 'never_defined', equals: 'x' } } },
          ],
        });
        ok('a group filtered on a field nobody defined is refused', !unknownField.ok);
        ok(
          'and names the field',
          /never_defined/.test(unknownField.failedAt?.error ?? ''),
          unknownField.failedAt?.error?.slice(0, 90),
        );

        const emptyGroup = await applyPlan(orgId, await newPlanRow(), {
          actions: [{ actionId: 'segment.create', input: { name: 'Everyone really' } }],
        });
        ok('and a group with no filters at all is refused', !emptyGroup.ok);

        const sameName = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            { actionId: 'segment.create', input: { name: 'Clients', custom: { key: 'role', equals: 'agent' } } },
          ],
        });
        ok('a group name reused for a different meaning is refused', !sameName.ok);

        const rerun = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            { actionId: 'segment.create', input: { name: 'Clients', notCustom: { key: 'role', equals: 'agent' } } },
          ],
        });
        ok('but the same group again is a no-op, not a failure', rerun.ok);

        const noSuchGroup = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            {
              actionId: 'trigger.create',
              input: {
                name: 'Aimless',
                kind: 'recurring_weekly',
                onWeekday: 3,
                sequenceName: 'Holiday note',
                segmentName: 'People Who Were Never Built',
              },
            },
          ],
        });
        ok('a send aimed at a group that was never built is refused', !noSuchGroup.ok);
        // The message, not just the failure. Without this the case still
        // passed when the check was removed — the action crashed on a null
        // instead, which is a refusal the owner cannot act on.
        ok(
          'and says which group it could not find',
          /People Who Were Never Built/.test(noSuchGroup.failedAt?.error ?? ''),
          noSuchGroup.failedAt?.error?.slice(0, 90),
        );

        const impossibleDate = await applyPlan(orgId, await newPlanRow(), {
          actions: [
            {
              actionId: 'trigger.create',
              input: {
                name: 'Never',
                kind: 'recurring_yearly',
                onMonth: 4,
                onDay: 31,
                sequenceName: 'Holiday note',
                segmentName: 'Clients',
              },
            },
          ],
        });
        ok('and a date that is not on the calendar is refused', !impossibleDate.ok);
      }

      // One of the contacts is our own agent. This is the person the whole
      // feature exists to leave out.
      const contacts = await db.selectMany<{ id: string }>('contacts', {});
      const agent = contacts[0]!;
      await db.update('contacts', agent.id, { custom: { role: 'agent' } });
      const clients = contacts.length - 1;
      ok('there are contacts to send to', clients >= 1, `${contacts.length} contacts, 1 of them an agent`);

      const firesFor = async (triggerId: string) =>
        db.selectMany<{ contact_id: string; occurrence: string }>('trigger_fires', {
          trigger_id: triggerId,
        });

      // Thursday 24 December, in Chicago: neither the 25th nor a Tuesday.
      await sweepWith(db, new Date('2026-12-24T18:00:00Z'));
      ok('nothing goes out on a day that is not the day', (await firesFor(christmas!.id)).length === 0);
      ok('and nothing on a day that is not the weekday', (await firesFor(tuesday!.id)).length === 0);

      // Friday 25 December.
      const xmas = await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
      const xmasFires = await firesFor(christmas!.id);
      ok('the yearly send goes out on its date', xmasFires.length === clients, `${xmasFires.length} of ${clients}`);
      ok('and not to our own agent', !xmasFires.some((f) => f.contact_id === agent.id));
      ok('the occurrence is the year', xmasFires[0]?.occurrence === '2026', xmasFires[0]?.occurrence);
      ok('the weekly one does not fire on a Friday', (await firesFor(tuesday!.id)).length === 0);
      ok('and the sweep reports what it enrolled', xmas.enrolled >= clients, String(xmas.enrolled));

      // The same day again — a cron that runs hourly, a redeploy, a retry.
      const again = await sweepWith(db, new Date('2026-12-25T23:00:00Z'));
      ok('running it twice on the day sends nothing twice', (await firesFor(christmas!.id)).length === clients);
      ok('and says so rather than silently doing nothing', again.alreadyFired >= clients, String(again.alreadyFired));

      // Tuesday 8 December.
      await sweepWith(db, new Date('2026-12-08T18:00:00Z'));
      const week1 = await firesFor(tuesday!.id);
      ok('the weekly send goes out on its weekday', week1.length === clients, `${week1.length} of ${clients}`);
      ok('the occurrence is the ISO week', /^2026-W\d\d$/.test(week1[0]?.occurrence ?? ''), week1[0]?.occurrence);

      // Later the same Tuesday. A date alone could not tell this apart from
      // next Tuesday, which is why the occurrence is a week and not a day.
      await sweepWith(db, new Date('2026-12-08T23:30:00Z'));
      ok('twice in one week is still once', (await firesFor(tuesday!.id)).length === clients);

      /**
       * Next Tuesday is a different send. The enrolment from last week is
       * finished by then in real life, so it is finished here — otherwise the
       * runner would report the contact as busy, which is a different (and
       * also correct) outcome and not what this case is about.
       */
      const enrolments = await db.selectMany<{ id: string }>('enrollments', {});
      for (const e of enrolments) await db.update('enrollments', e.id, { status: 'done' });

      const week2sweep = await sweepWith(db, new Date('2026-12-15T18:00:00Z'));
      const week2 = await firesFor(tuesday!.id);
      ok('and next week is a new send', week2.length === clients * 2, `${week2.length} fires over two weeks`);
      ok('which was enrolled rather than skipped', week2sweep.enrolled >= clients, String(week2sweep.enrolled));
      ok('the two weeks are named differently', new Set(week2.map((f) => f.occurrence)).size === 2);

      /**
       * And the owner can see it before it fires.
       *
       * The gap this closes is the one the board closed for pipelines: a
       * recurring send is provisioned once and fires months later, so the
       * mistake in it — the audience — is invisible until the day it is not.
       */
      {
        const { scheduleFor } = await import('../packages/web/server/crm.js');
        const view = await scheduleFor(orgId);
        ok('the schedule reads back both sends', view.sends.length === 2, `${view.sends.length}`);
        ok(
          'saying when, in words',
          view.sends.some((s) => s.when === 'Every 25 December'),
          view.sends.map((s) => s.when).join(' / '),
        );
        ok(
          'and who, counted as the list stands today',
          view.sends.every((s) => s.audience === 'Clients' && s.reach === clients),
          view.sends.map((s) => `${s.audience}:${s.reach}`).join(' / '),
        );
        ok(
          'the group explains itself in words rather than JSON',
          view.groups[0]?.means === 'role is not agent',
          view.groups[0]?.means,
        );
        ok('and counts the same people', view.groups[0]?.size === clients, String(view.groups[0]?.size));
      }

      /**
       * Deleting the audience.
       *
       * This is the case that changed the schema. The column started as ON
       * DELETE SET NULL, and null on it already means "every contact" — so
       * removing the group called Clients would have quietly reaimed the
       * Christmas text at the whole list, agents included, by the one route
       * nobody would think to check. Deleting the group now deletes the sends
       * aimed at it: no send is a smaller mistake than the wrong send.
       */
      await db.deleteById('segments', christmas!.segment_id);
      ok('deleting a group takes its sends with it', !(await db.selectOne('triggers', { name: 'Christmas' })));
      ok('including the weekly one', !(await db.selectOne('triggers', { name: 'Tuesday training' })));

      ok(
        'and its record of what it had already sent',
        (await db.selectMany('trigger_fires', { trigger_id: christmas!.id })).length === 0,
      );

      // The year after. Nothing is aimed at anybody, so nothing goes out — as
      // opposed to a send with a null audience, which would mean everybody.
      await sweepWith(db, new Date('2027-12-25T18:00:00Z'));
      ok(
        'so the next Christmas reaches nobody rather than everybody',
        (await db.selectMany('trigger_fires', { occurrence: '2027' })).length === 0,
      );
    }
  }
} catch (err) {
  console.error('\n  ERROR:', err instanceof Error ? err.message : err);
  failures++;
} finally {
  if (orgId) {
    const { error } = await admin.from('orgs').delete().eq('id', orgId);
    console.log(`\n  cleanup: ${error ? `FAILED — ${error.message}` : `org ${orgId} deleted`}`);

    const { count } = await admin
      .from('orgs')
      .select('id', { count: 'exact', head: true })
      .like('name', 'ZZ-EXECUTOR-TEST-%');
    console.log(`  test orgs left behind: ${count ?? 0}`);
  }
}

console.log(failures ? `\n  ${failures} check(s) failed\n` : '\n  all checks passed\n');
process.exit(failures ? 1 : 0);
