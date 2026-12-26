/**
 * Does the suite actually bite?
 *
 * A passing test suite says nothing about whether it would catch a mistake.
 * This breaks one guard at a time — deletes the consent check, ignores STOP,
 * lets a cancelled meeting text somebody — and re-runs the tests. A guard whose
 * removal keeps everything green is a promise kept only by the code happening
 * to be right, and this product makes promises that cost a client their number
 * if they turn out to be comments.
 *
 * The first run of this found nine of eighteen: sendSms and notifyOwner had no
 * test at all, so consent, STOP, quiet hours, the daily cap, carrier
 * registration and the idempotency key were all unguarded — and three rules
 * about which appointment reminders survive a reschedule or a no-show were
 * unreachable from any test.
 *
 * Each mutation is applied, tested and reverted with git, so the working tree
 * must be clean before it runs. If it is interrupted, `git status` shows what
 * is still mutated and `git checkout --` puts it back.
 *
 *   npm run mutate            every mutation, unit suite then live eval
 *   npm run mutate -- --fast  unit suite only (no database needed)
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

/**
 * What each entry means: if this line stopped doing its job, which test would
 * notice? Everything here is a real failure somebody would eventually see —
 * a text at 4am, a double birthday message, a reminder to somebody who
 * cancelled.
 */
const MUTATIONS = [
  // ---------------------------------------------------------- the send gate
  {
    name: 'consent is no longer required before a marketing text',
    file: 'packages/messaging/src/send.ts',
    from: "    return refuse(db, msg, 'no_consent', now);",
    to: '    void 0;',
  },
  {
    name: 'STOP no longer blocks a send',
    file: 'packages/messaging/src/send.ts',
    from: "  if (await hasOptedOut(db, msg.contactId)) return refuse(db, msg, 'opted_out', now);",
    to: "  if (false) return refuse(db, msg, 'opted_out', now);",
  },
  {
    name: 'quiet hours no longer hold a text back',
    file: 'packages/messaging/src/send.ts',
    from: "  if (inQuietHours(now, contact.timezone)) return refuse(db, msg, 'quiet_hours', now);",
    to: "  if (false) return refuse(db, msg, 'quiet_hours', now);",
  },
  {
    name: 'the daily cap counts messages instead of segments',
    file: 'packages/messaging/src/send.ts',
    from: "  if (sentToday + segmentCount(msg.body) > limits.segmentsPerDay) return 'daily_cap_reached';",
    to: "  if (sentToday + 1 > limits.segmentsPerDay) return 'daily_cap_reached';",
  },
  {
    name: 'the daily carrier cap stops applying',
    file: 'packages/messaging/src/send.ts',
    from: '  if (cap) return refuse(db, msg, cap, now);',
    to: '  if (false) return refuse(db, msg, cap, now);',
  },
  {
    name: 'an unapproved campaign can send anyway',
    file: 'packages/messaging/src/send.ts',
    from: "  if (org.campaign_status !== 'approved') return refuse(db, msg, 'campaign_not_approved', now);",
    to: "  if (false) return refuse(db, msg, 'campaign_not_approved', now);",
  },
  {
    name: 'a text can be sent twice when the same key is reserved twice',
    file: 'packages/messaging/src/send.ts',
    from: "      idempotency_key: msg.idempotencyKey,\n    });\n    messageId = row.id;\n  } catch (err) {\n    if (isUniqueViolation(err))",
    to: "      idempotency_key: msg.idempotencyKey,\n    });\n    messageId = row.id;\n  } catch (err) {\n    if (false)",
  },
  {
    name: 'an owner alert can be sent twice when the same key is reserved twice',
    file: 'packages/messaging/src/send.ts',
    from: "      idempotency_key: alert.idempotencyKey,\n    });\n    messageId = row.id;\n  } catch (err) {\n    if (isUniqueViolation(err))",
    to: "      idempotency_key: alert.idempotencyKey,\n    });\n    messageId = row.id;\n  } catch (err) {\n    if (false)",
  },
  {
    name: 'an owner who replied STOP is alerted anyway',
    file: 'packages/messaging/src/send.ts',
    from: "  if (settings.opted_out_at) return refuseAlert(db, alert, 'opted_out', now);",
    to: "  if (false) return refuseAlert(db, alert, 'opted_out', now);",
  },
  {
    name: 'a message that did not go keeps its key, so it can never be sent',
    file: 'packages/messaging/src/send.ts',
    from: "      ...(why ? { status: 'refused', refused_reason: why, idempotency_key: null } : {}),",
    to: "      ...(why ? { status: 'refused', refused_reason: why } : {}),",
  },
  {
    name: 'a message that may have gone is sent again',
    file: 'packages/messaging/src/send.ts',
    from: "      ...(why ? { status: 'refused', refused_reason: why, idempotency_key: null } : {}),",
    to: "      status: 'refused', refused_reason: why ?? 'send_failed', idempotency_key: null,",
  },
  {
    name: 'a STOP the carrier reports is not written down',
    file: 'packages/messaging/src/send.ts',
    from: "  if (result.status === 'refused' && result.reason === 'opted_out') {\n    await db.insert(",
    to: "  if (false) {\n    await db.insert(",
  },
  {
    name: 'a run sends one text and puts the rest off',
    file: 'packages/messaging/src/send.ts',
    from: "  if ((recent ?? 0) >= limits.perMinuteAtt) return 'rate_limited';",
    to: "  if ((recent ?? 0) >= limits.perSecond) return 'rate_limited';",
  },
  {
    name: 'a weekly or yearly send goes once and never again',
    file: 'packages/messaging/src/triggers.ts',
    from: '    run: (existing.run ?? 1) + 1,',
    to: '    run: 1,',
  },
  {
    name: 'a text from a lead is saved in a way the database refuses',
    file: 'packages/messaging/src/inbound.ts',
    from: '    segments: segmentCount(body),',
    to: '    segments: 0,',
  },
  {
    name: 'opening an unsubscribe link is enough, so a mail scanner does it',
    file: 'packages/web/server/routes.ts',
    from: "    if (method === 'GET') {\n      return page(",
    to: "    if (false) {\n      return page(",
  },

  // ------------------------------------------------------------- the sweeps
  {
    name: 'a stage trigger fires every sweep instead of on the change',
    file: 'packages/messaging/src/triggers.ts',
    from: "    if (trigger.kind === 'stage_change') continue;",
    to: '    if (false) continue;',
  },
  {
    name: 'a recurring send ignores its group and goes to everybody',
    file: 'packages/messaging/src/triggers.ts',
    from: '  const contactIds = trigger.segment_id\n    ? await contactsInSegment(db, trigger.segment_id)\n    : (await db.selectAll<{ id: string }>(\'contacts\', {})).map((c) => c.id);',
    to: "  const contactIds = (await db.selectAll<{ id: string }>('contacts', {})).map((c) => c.id);",
  },
  {
    name: 'a deleted group falls back to everybody',
    file: 'packages/messaging/src/triggers.ts',
    from: '  if (!segment) return [];',
    to: "  if (!segment) return (await db.selectAll<{ id: string }>('contacts', {})).map((c) => c.id);",
  },
  {
    name: 'a yearly send is keyed by the date, which never repeats',
    file: 'packages/messaging/src/triggers.ts',
    from: '      ? String(today.year)',
    to: '      ? today.iso',
  },
  {
    name: 'a weekly send is keyed by the day, so two sweeps in a week send twice',
    file: 'packages/messaging/src/triggers.ts',
    from: '      : isoWeek(today.year, today.month, today.day);',
    to: '      : today.iso;',
  },
  {
    name: 'a contact already mid-sequence is restarted instead of left alone',
    file: 'packages/messaging/src/triggers.ts',
    from: "  if (existing.status === 'active') return 'busy';",
    to: "  if (false) return 'busy';",
  },

  // -------------------------------------------------------------- meetings
  {
    name: 'a sent appointment reminder is rewritten when the meeting moves',
    file: 'packages/web/server/appointments.ts',
    from: '    if (already.sent_at) continue;',
    to: '    if (false) continue;',
  },
  {
    name: 'marking a no-show leaves its reminders to go out',
    file: 'packages/web/server/appointments.ts',
    from: "    for (const r of pending) await db.deleteById('appointment_reminders', r.id);",
    to: '    void pending;',
  },
  {
    name: 'a meeting in the past can be booked',
    file: 'packages/web/server/appointments.ts',
    from: '  if (startsAt.getTime() < Date.now()) {',
    to: '  if (false) {',
  },
  {
    name: 'a cancelled meeting still sends its reminders',
    file: 'packages/messaging/src/appointment-sweep.ts',
    from: "    if (!appointment || appointment.status !== 'scheduled') {",
    to: '    if (!appointment) {',
  },
  {
    name: 'a reminder is sent again on the next sweep',
    file: 'packages/messaging/src/appointment-sweep.ts',
    from: "    await db.update('appointment_reminders', reminder.id, { sent_at: now.toISOString() });",
    to: '    void reminder;',
  },

  // ------------------------------------------------------------- the models
  {
    name: 'a cut-off answer is not reported as cut off',
    file: 'packages/agents/src/run.ts',
    from: "      const truncated = res.stop_reason === 'max_tokens';",
    to: '      const truncated = false;',
  },

  {
    name: 'a spending limit reaches the owner as a raw provider error',
    file: 'packages/agents/src/run.ts',
    from: '    throw classifyModelError(err) ?? err;',
    to: '    throw err;',
  },
  {
    name: 'the Coach is not told what it has already asked',
    file: 'packages/agents/src/interview.ts',
    from: '    else if (asked >= ASK_LIMIT) state.exhausted.push({ id: topic.id, label: topic.label, asked });',
    to: '    else if (false) state.exhausted.push({ id: topic.id, label: topic.label, asked });',
  },
  {
    name: 'a question already asked is let through again',
    file: 'packages/agents/src/interview.ts',
    from: '    if (shared / asked.size >= 0.67) return true;',
    to: '    if (false) return true;',
  },

  // ---------------------------------------------------------- conversations
  {
    name: 'a conversation is not written back, so every turn after the first is lost',
    file: 'packages/web/server/routes.ts',
    from: '  if (named) await persist(named[1]!);',
    to: '  if (false) await persist(named[1]!);',
  },
  {
    name: 'an expired conversation still answers',
    file: 'packages/db/src/sessions.ts',
    from: '  if (expiresAt <= now) return null;',
    to: '  if (false) return null;',
  },
  {
    name: 'the diagnosis draft comes back as a bare object, without its methods',
    file: 'packages/web/server/sessions.ts',
    from: '    draft: DiagnosisDraft.restore(data.draft as Record<string, unknown>),',
    to: '    draft: data.draft as never,',
  },

  // ------------------------------------------------------- the scheduled jobs
  {
    name: 'the cron endpoints stop being behind a secret',
    file: 'packages/web/server/routes.ts',
    from: "    if (!allowed) {",
    to: '    if (false) {',
  },
  {
    name: 'one org failing stops every other org from running',
    file: 'packages/web/server/runner-endpoint.ts',
    from: '      summary.failed.push({ orgId, error: err instanceof Error ? err.message : String(err) });',
    to: '      throw err;',
  },
  {
    name: 'a cron run keeps going past its deadline until the platform kills it',
    file: 'packages/web/server/runner-endpoint.ts',
    from: '    if (clock() >= deadline) {',
    to: '    if (false) {',
  },

  // ------------------------------------------------------------ the builder
  {
    name: 'a build no longer rolls back when a step fails',
    file: 'packages/blocks/src/executor.ts',
    from: '      else await db.deleteById(effect.entity, effect.entityId);',
    to: '      else void effect;',
  },
  {
    name: 'a segment naming an undefined field is built anyway',
    file: 'packages/blocks/src/actions.ts',
    from: '      if (unknown.length) {',
    to: '      if (false) {',
  },
  {
    name: 'a trigger can name a group that was never built',
    file: 'packages/blocks/src/actions.ts',
    from: '      if (!segment) {',
    to: '      if (false && !segment) {',
  },
  {
    name: 'an unknown stage in a segment selects everybody',
    file: 'packages/messaging/src/segments.ts',
    from: '      return [];\n    }',
    to: '      return ids;\n    }',
  },
  {
    name: 'a lead can be moved to a stage that is not on the pipeline',
    file: 'packages/web/server/crm.ts',
    from: '    if (!target) return { ok: false, error:',
    to: '    if (false) return { ok: false, error:',
  },
  // ------------------------------------------------ the Builder's 60 seconds
  {
    name: 'an accepted plan no longer ends the run',
    file: 'packages/agents/src/run.ts',
    from: '          if (opts.stopWhen?.(call.name, out)) done = true;',
    to: '          void 0;',
  },
  {
    name: 'the Builder is shown action names but not what they take',
    file: 'packages/agents/src/builder.ts',
    from: '\\n  input: ${inputShape(a)}',
    to: '',
  },
  {
    name: 'a plan can define a name field the contact already has',
    file: 'packages/blocks/src/actions.ts',
    from: '      if (builtIn) {',
    to: '      if (false) {',
  },  {
    name: 'a plan that ends in prose is no longer asked to submit',
    file: 'packages/agents/src/run.ts',
    from: '      if (calls.length === 0 && opts.mustCallTool && !truncated && !reminded && tools.length > 0) {',
    to: '      if (false) {',
  },
  {
    name: 'an oversized plan is refused without saying by how much',
    file: 'packages/agents/src/builder.ts',
    from: '      if (count > MAX_PLAN_ACTIONS) {',
    to: '      if (false) {',
  },
];

const fast = process.argv.includes('--fast');

/**
 * Line endings are matched loosely on purpose. Git checks some of these files
 * out with CRLF, which silently turned a multi-line mutation into a no-op —
 * and a mutation that does not apply looks exactly like a test that caught it.
 */
const pattern = (from) =>
  new RegExp(
    from
      .split('\n')
      .map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\r?\\n'),
  );

const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
if (dirty) {
  console.error(`\n  The working tree has changes, and this reverts files with git.\n\n${dirty}\n`);
  process.exit(1);
}

const fails = (cmd) => {
  try {
    execSync(cmd, { encoding: 'utf8', stdio: 'pipe' });
    return false;
  } catch {
    return true;
  }
};

console.log(`\n  ${MUTATIONS.length} mutations${fast ? ', unit suite only' : ''}\n`);

const missed = [];
for (const mutation of MUTATIONS) {
  const source = readFileSync(mutation.file, 'utf8');
  const rx = pattern(mutation.from);

  // The code moved. Silence here would read as a pass, so it is said out loud.
  if (!rx.test(source)) {
    console.log(`  SKIP            ${mutation.name}`);
    missed.push({ ...mutation, where: 'SKIPPED — the code moved, so this no longer tests anything' });
    continue;
  }

  writeFileSync(mutation.file, source.replace(rx, mutation.to));
  const where = fails('npx vitest run --silent')
    ? 'unit suite'
    : !fast && fails('npx tsx evals/executor-live.mts')
      ? 'live eval only'
      : 'NOWHERE';
  execSync(`git checkout -- "${mutation.file}"`);

  console.log(`  ${where.padEnd(15)} ${mutation.name}`);
  if (where === 'NOWHERE') missed.push({ ...mutation, where });
}

if (!missed.length) {
  console.log('\n  every guard is held by a test\n');
  process.exit(0);
}

console.log(`\n  ${missed.length} guard(s) nothing is checking:\n`);
for (const m of missed) console.log(`    ${m.name}\n      ${m.file} — ${m.where}`);
console.log('');
process.exit(1);
