import {
  Diagnosis,
  PainPoint,
  Requested,
  fieldsNeedingConfirmation,
  remedyLines,
  distinctSequenceNames,
} from '@monabright/shared';
import { randomUUID } from 'node:crypto';
import {
  createSession,
  getSession,
  persist,
  type Board,
  type Lead,
  type Session,
} from './sessions.js';
import { GREETING, scriptedTurn } from './coach-scripted.js';
import { demoApply, planWithPreview } from './demo-build.js';
import { liveApply, livePlan, liveReady, liveTurn, registrationHold, syncLiveOrg } from './coach-live.js';
import { readiness } from './ready.js';
import { ModelUnavailable, SpendCapReached } from '@monabright/agents';
import { describePlan } from '@monabright/blocks';
import { placeCall, voiceCompletion, voiceReady, voiceWebhook } from './voice.js';
import { endWebCall, grantWebCall, voiceWebReady, webCompletion, webWebhook } from './voice-web.js';
import { cleanProfile, getProfile, markBuilt, saveProfile, seedDraft } from './profile.js';
import { publishForm, renderForm, renderPublicForm, sessionForFormKey, submitLead } from './capture.js';
import { latestFormKey, publicFormByKey, submitPublicLead } from './public-form.js';
import { renderPolicy, renderPublishedPolicy } from './policy.js';
import {
  everyOrg,
  runSequences,
  sweepOrgAppointments,
  sweepOrgTriggers,
} from './runner-endpoint.js';
import {
  addLead,
  boardFor,
  contactForLead,
  dashboardFor,
  moveLead,
  recordSnapshot,
  saveTeamMember,
  setTarget,
  scheduleFor,
  teamFor,
} from './crm.js';
import {
  appointmentsFor,
  bookAppointment,
  markAppointment,
  rescheduleAppointment,
} from './appointments.js';
import { authReady, bearer, identify, refresh, requires, signIn, signUp } from './auth.js';

/**
 * The API.
 *
 * Small on purpose. The browser holds no state the server does not, and it
 * never talks to a model, a carrier or a database — the same chokepoints that
 * hold everywhere else in this repo hold here.
 */

export interface Reply {
  status: number;
  body?: unknown;
  /** Raw body. Used by the voice channel, which must answer with SSE. */
  text?: string;
  /** A body written as it is produced. Browser voice only — see voice-web.ts. */
  stream?(write: (chunk: string) => void): Promise<void>;
  headers?: Record<string, string>;
}

/**
 * The failures that are not bugs, as something a person can read.
 *
 * Two kinds reach here, and both used to arrive on the screen as whatever the
 * code that raised them happened to say:
 *
 *   ModelUnavailable — the provider refused: out of allowance, a bad key, busy.
 *   It carries its own sentence (see packages/agents/src/errors.ts).
 *
 *   SpendCapReached — our own daily ceiling. Its message says "Raise
 *   DAILY_USD_CAP", which is right for the log and wrong for a client: that
 *   is an instruction to whoever runs the deployment. The person talking to
 *   Sage gets the part that is theirs — it is paused, and when it comes back.
 *
 * Anything else returns null and is rethrown as itself, because softening an
 * unrecognised error into "try again later" is how a real defect goes
 * unreported for a week.
 */
export function failureReply(err: unknown): Reply | null {
  if (err instanceof ModelUnavailable) {
    return { status: err.status, body: { error: err.userMessage, reason: err.reason } };
  }
  if (err instanceof SpendCapReached) {
    return {
      status: 503,
      body: {
        error: "Sage has reached today's usage limit and will be back at midnight UTC.",
        reason: 'daily_cap',
      },
    };
  }
  return null;
}


const ok = (body: unknown): Reply => ({ status: 200, body });
const bad = (message: string, status = 400): Reply => ({ status, body: { error: message } });

/**
 * Every request, and then the conversation it changed.
 *
 * The routes below mutate the session in front of them — push a turn onto the
 * history, set the approved diagnosis, move a lead — the way they always have.
 * What is new is that a session now lives in the database between requests, so
 * something has to write it back, and doing that here rather than in forty
 * routes means no route can forget.
 *
 * Only the session the path names. A request that touches no session writes
 * nothing, and persist() is a no-op when there is no database — which is demo
 * mode and the test suite, where the cache is the whole store.
 */
export async function handle(
  method: string,
  path: string,
  body: any,
  headers: Record<string, unknown> = {},
): Promise<Reply | null> {
  let reply: Reply | null;
  try {
    reply = await route(method, path, body, headers);
  } catch (err) {
    const known = failureReply(err);
    if (!known) throw err;
    console.error(`${method} ${path}: ${(known.body as { reason: string }).reason} — ${err instanceof Error ? err.message : String(err)}`);
    reply = known;
  }

  const named = /^\/api\/sessions\/([0-9a-f-]{36})/.exec(path);
  if (named) await persist(named[1]!);

  // A session created by this request is named in what goes back, not in the
  // path — so it is picked up from the reply rather than guessed.
  const created =
    (path === '/api/sessions' || path === '/api/workspace') &&
    method === 'POST' &&
    reply?.body &&
    typeof reply.body === 'object'
      ? (reply.body as { id?: string }).id
      : undefined;
  if (created) await persist(created);

  return reply;
}

/** The CRM's own actions: these never belong to a conversation that can end. */
const CRM_ACTIONS = new Set(['/leads', '/move', '/appointments', '/book', '/mark', '/reschedule', '/schedule', '/team', '/dashboard', '/snapshot', '/target']);

async function route(
  method: string,
  path: string,
  body: any,
  headers: Record<string, unknown> = {},
): Promise<Reply | null> {
  /**
   * What is actually wrong.
   *
   * /api/health reports whether the environment variables are present;
   * this one uses them. A key that is present and wrong looks identical to a
   * key that is right until something tries it, and the thing that tries it
   * first should not be a customer clicking Start.
   *
   * Public, like health, and it says nothing a caller could not learn by
   * pressing the button — no values, only whether each dependency answered.
   */
  if (path === '/api/ready' && method === 'GET') {
    return ok(await readiness());
  }

  if (path === '/api/health' && method === 'GET') {
    const live = liveReady();
    const voice = voiceReady();
    return ok({
      mode: live.ok ? 'live' : 'demo',
      liveAvailable: live.ok,
      missingEnv: live.missing,
      voiceAvailable: voice.ok,
      voiceMissingEnv: voice.missing,
      // Browser voice is a separate capability from the phone channel: it
      // needs a public key and a reachable URL, not a phone number.
      vapiWebAvailable: voiceWebReady().ok,
      vapiWebMissingEnv: voiceWebReady().missing,
      authAvailable: authReady().ok,
      authMissingEnv: authReady().missing,
    });
  }

  // ---------------------------------------------------------------- auth
  if (path === '/api/auth/signup' && method === 'POST') {
    const result = await signUp(
      String(body?.email ?? '').trim(),
      String(body?.password ?? ''),
      String(body?.businessName ?? ''),
    );
    return result.ok ? ok(result) : bad(result.error ?? 'Could not sign up.');
  }

  if (path === '/api/auth/signin' && method === 'POST') {
    const result = await signIn(String(body?.email ?? '').trim(), String(body?.password ?? ''));
    // 401, not 400: the credentials were understood and rejected.
    return result.ok ? ok(result) : { status: 401, body: { error: result.error } };
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const identity = await identify(
      typeof headers['authorization'] === 'string' ? headers['authorization'].slice(7).trim() : '',
    );
    return identity
      ? ok({ ok: true, identity })
      : { status: 401, body: { error: 'Sign in to continue.' } };
  }

  if (path === '/api/auth/refresh' && method === 'POST') {
    const result = await refresh(String(body?.refreshToken ?? ''));
    return result.ok ? ok(result) : { status: 401, body: { error: result.error } };
  }

  /**
   * The CRM an account already has, opened again.
   *
   * A conversation lives an hour; the CRM it built lives in the database for
   * good. Before this the only door into the board was the conversation that
   * built it, so an owner who came back the next day had a working CRM and no
   * way to reach it. This opens a fresh session on their own org, already at
   * the built stage, and every CRM screen works through it unchanged.
   */
  /**
   * The sign-up profile: what Sage reads before the first word and never asks
   * for again. Contract level, licensed states, WFG or not, building a team,
   * and the name they want to be called. Never phone, email or legal name.
   */
  if (path === '/api/profile' && (method === 'GET' || method === 'POST')) {
    if (!authReady().ok) return bad('Accounts are not configured on this server.', 409);
    const allowed = await requires(headers, 'read');
    if (!allowed.ok) return { status: allowed.status, body: { error: allowed.error } };
    const { orgId, userId } = allowed.identity;
    if (method === 'GET') return ok({ profile: await getProfile(orgId, userId) });
    return ok({ profile: await saveProfile(orgId, userId, cleanProfile(body)) });
  }

  if (path === '/api/workspace' && method === 'POST') {
    if (!authReady().ok) return bad('Accounts are not configured on this server.', 409);
    const allowed = await requires(headers, 'read');
    if (!allowed.ok) return { status: allowed.status, body: { error: allowed.error } };

    // Nothing built yet is an ordinary state for a new account, not an error.
    const board = await boardFor(allowed.identity.orgId);
    if (!board) return ok({ built: false });

    const session = createSession('live', 'text');
    session.orgId = allowed.identity.orgId;
    session.owner = allowed.identity.userId;
    session.stage = 'built';
    session.board = board;
    // Whose CRM it is, for the sidebar: the business and owner the account holds.
    await seedDraft(allowed.identity.orgId, allowed.identity.userId, session.draft).catch(() => {});
    session.formKey = (await latestFormKey(session.orgId).catch(() => null)) ?? undefined;
    return ok(view(session));
  }

  /**
   * The sequence runner, poked from outside.
   *
   * The runner lives in Node because sendSms is the single chokepoint every
   * message passes through, and that must not be duplicated into a second
   * runtime. So the scheduler — pg_cron, an edge function, a cron container —
   * does not send anything itself. It calls this.
   */
  /**
   * The scheduled jobs, for every org at once.
   *
   * Separate from the three POST endpoints above rather than replacing them,
   * because they answer to different callers. Those take an orgId and are for
   * running one tenant's work by hand — while debugging, or after fixing
   * something for one client. These are what a hosted scheduler calls, and a
   * scheduler cannot pass an argument.
   *
   * GET, because that is what Vercel Cron sends and it is not negotiable.
   * That is not a licence to make them safe to browse: each one does real work
   * and each one is behind a secret. Two are accepted — the Bearer token
   * Vercel attaches from CRON_SECRET, and the x-internal-secret the other
   * endpoints use, so the same URL can be poked by hand with curl.
   */
  const cronJob = /^\/api\/internal\/cron\/(sequences|triggers|appointments)$/.exec(path);
  if (cronJob && (method === 'GET' || method === 'POST')) {
    const cronSecret = process.env.CRON_SECRET;
    const internal = process.env.INTERNAL_SECRET;
    const bearer = String(headers['authorization'] ?? '');

    const allowed =
      (cronSecret && bearer === `Bearer ${cronSecret}`) ||
      (internal && headers['x-internal-secret'] === internal);

    // Refused when neither secret is even configured, rather than open. A
    // deployment that forgot to set them must not expose a job that sends
    // messages to the whole world.
    if (!allowed) {
      return { status: 401, body: { error: 'Bad or missing cron credentials' } };
    }

    return ok(await everyOrg(cronJob[1] as 'sequences' | 'triggers' | 'appointments'));
  }

  if (path === '/api/internal/run-sequences' && method === 'POST') {
    const expected = process.env.INTERNAL_SECRET;
    if (!expected || headers['x-internal-secret'] !== expected) {
      return { status: 401, body: { error: 'Bad or missing x-internal-secret' } };
    }
    return ok(await runSequences(String(body?.orgId ?? '')));
  }

  /**
   * The date sweep, poked from outside.
   *
   * Its own endpoint rather than a flag on the one above, because the two run
   * on different clocks: a sequence tick is minute-by-minute, a date sweep is
   * asking whether anyone's date came round and that changes once a day.
   *
   * Same authorisation, and the same division of labour — this decides that a
   * follow-up is owed, and every message it leads to still leaves through
   * sendSms.
   */
  if (path === '/api/internal/sweep-triggers' && method === 'POST') {
    const expected = process.env.INTERNAL_SECRET;
    if (!expected || headers['x-internal-secret'] !== expected) {
      return { status: 401, body: { error: 'Bad or missing x-internal-secret' } };
    }
    return ok(await sweepOrgTriggers(String(body?.orgId ?? '')));
  }

  /**
   * Appointment reminders that have come due.
   *
   * The third clock. Same authorisation as the other two, and the same
   * division of labour: this decides a reminder is owed, and the message
   * still leaves through sendSms under every check that applies to any other
   * text — including consent for the transactional kind, which is what stops
   * a reminder going to somebody who only agreed to marketing.
   */
  if (path === '/api/internal/sweep-appointments' && method === 'POST') {
    const expected = process.env.INTERNAL_SECRET;
    if (!expected || headers['x-internal-secret'] !== expected) {
      return { status: 401, body: { error: 'Bad or missing x-internal-secret' } };
    }
    return ok(await sweepOrgAppointments(String(body?.orgId ?? '')));
  }

  /**
   * The hosted lead capture form.
   *
   * Public on purpose — a lead capture form behind a login captures nothing.
   * It serves HTML rather than JSON, which is why Reply carries a raw body.
   */
  const html = (text: string, status = 200): Reply => ({
    status,
    text,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

  /**
   * The form itself.
   *
   * The database first, then the session. That order matters: a built form's
   * address is meant to outlive the conversation that produced it — it goes on
   * a business card — and it used to resolve only against an in-memory map, so
   * a client's link died when their session expired.
   *
   * The session lookup stays for demo mode, which has no database by design.
   */
  /**
   * Unsubscribe, from the link in every email.
   *
   * Recorded as an inbound STOP, which is what the send gate already reads as
   * an opt-out on every channel — so an unsubscribe cannot be honoured on one
   * path and missed on another. GET for the link a person clicks; POST for the
   * one-click request an inbox provider makes on their behalf.
   */
  const unsub = /^\/u\/([A-Za-z0-9._-]{20,200})$/.exec(path);
  if (unsub && (method === 'GET' || method === 'POST')) {
    const { readUnsubscribeToken, unsubscribeSecret } = await import('@monabright/messaging');
    const who = readUnsubscribeToken(unsub[1]!, unsubscribeSecret());
    if (!who) return html('That unsubscribe link is not valid.', 400);
    const { withOrg } = await import('@monabright/db');
    await withOrg(who.orgId, (db) =>
      db.insert('messages', {
        contact_id: who.contactId,
        channel: 'email',
        direction: 'in',
        body: 'STOP (unsubscribed by email link)',
        status: 'received',
        segments: 0,
      }),
    );
    return html(
      '<!doctype html><meta name="viewport" content="width=device-width"><title>Unsubscribed</title>' +
        '<body style="font-family:system-ui;max-width:32em;margin:15vh auto;padding:0 16px;line-height:1.5">' +
        '<h1 style="font-size:22px">You are unsubscribed.</h1><p>You will not get any more of these messages.</p></body>',
    );
  }

  const formPage = /^\/f\/([a-z0-9]{4,32})$/.exec(path);
  if (formPage && method === 'GET') {
    const published = await publicFormByKey(formPage[1]!);
    if (published) return html(renderPublicForm(published));

    const page = await renderForm(formPage[1]!);
    return page ? html(page) : html('This form is no longer available.', 404);
  }

  /**
   * The Privacy Policy and Terms the build published.
   *
   * Public, and deliberately on the same key as the form: A2P registration asks
   * for one reachable policy URL, and a carrier reviewing the campaign follows
   * the link from the opt-in page to check the wording matches.
   */
  const policyPage = /^\/f\/([a-z0-9]{4,32})\/(privacy|terms)$/.exec(path);
  if (policyPage && method === 'GET') {
    const which = policyPage[2] as 'privacy' | 'terms';

    // Database first, for the same reason as the form: a carrier follows this
    // link weeks after the conversation that produced it, and a page that only
    // existed while a session did would be a dead link on a live campaign.
    const published = await publicFormByKey(policyPage[1]!);
    if (published) return html(renderPublishedPolicy(published, which));

    const session = await sessionForFormKey(policyPage[1]!);
    if (!session) return html('This page is no longer available.', 404);
    return html(renderPolicy(session, which, policyPage[1]!).html);
  }

  const formPost = /^\/api\/f\/([a-z0-9]{4,32})$/.exec(path);
  if (formPost && method === 'POST') {
    const meta = {
      ip: typeof headers['x-forwarded-for'] === 'string' ? headers['x-forwarded-for'].split(',')[0]!.trim() : undefined,
      userAgent: typeof headers['user-agent'] === 'string' ? headers['user-agent'] : undefined,
    };

    // A published form takes its submissions straight to the database. The
    // session path below is demo mode, which has none.
    const published = await publicFormByKey(formPost[1]!);
    if (published) {
      const taken = await submitPublicLead(published, (body ?? {}) as Record<string, unknown>, meta);
      return taken.ok ? ok({ ok: true }) : bad(taken.error ?? 'Could not accept that.');
    }

    const result = await submitLead(formPost[1]!, (body ?? {}) as Record<string, unknown>, meta);
    if (!result.ok) return bad(result.error ?? 'Could not accept that.');
    return ok({ ok: true });
  }

  /**
   * The phone channel.
   *
   * Vapi calls in here as a custom LLM, so a spoken turn takes the same path
   * as a typed one. These routes carry their own shared-secret check inside
   * voice.js rather than relying on being unreachable.
   */
  if (path === '/api/voice/chat/completions' && method === 'POST') {
    return voiceCompletion(body, headers);
  }
  if (path === '/api/voice/webhook' && method === 'POST') {
    return voiceWebhook(body, headers);
  }
  /**
   * The browser channel.
   *
   * Three routes, and the middle one is the interesting one: it is the same
   * custom-LLM contract as the phone channel, but authorised by a token in the
   * path instead of a shared secret in a header — because this assistant is
   * handed to a browser and must not contain a secret. See voice-web.ts.
   */
  const grantCall = /^\/api\/voice\/web\/([0-9a-f-]{36})\/grant$/.exec(path);
  if (grantCall && method === 'POST') {
    const result = await grantWebCall(grantCall[1]!);
    return result.ok ? ok(result.grant) : bad(result.error, result.status);
  }

  const webTurn = /^\/api\/voice\/s\/([0-9a-f]{48})\/chat\/completions$/.exec(path);
  if (webTurn && method === 'POST') {
    return webCompletion(webTurn[1]!, body);
  }

  // Vapi's own account of how the call ended. Same token, same scope.
  const webReport = /^\/api\/voice\/s\/([0-9a-f]{48})\/webhook$/.exec(path);
  if (webReport && method === 'POST') {
    return webWebhook(webReport[1]!, body);
  }

  const endCall = /^\/api\/voice\/web\/([0-9a-f-]{36})\/end$/.exec(path);
  if (endCall && method === 'POST') {
    return ok(await endWebCall(endCall[1]!, Number(body?.seconds ?? 0)));
  }

  if (path === '/api/voice/call' && method === 'POST') {
    const number = String(body?.phoneNumber ?? '').trim();
    if (!/^\+[1-9]\d{7,14}$/.test(number)) {
      return bad('phoneNumber must be in E.164 form, e.g. +15551234567');
    }
    return ok(await placeCall(number));
  }

  if (path === '/api/sessions' && method === 'POST') {
    const live = liveReady();
    const wanted = body?.mode === 'live' || body?.mode === 'demo' ? body.mode : null;
    if (wanted === 'live' && !live.ok) {
      return bad(`Live mode needs ${live.missing.join(', ')} in .env.local`, 409);
    }
    const mode = wanted ?? (live.ok ? 'live' : 'demo');

    /**
     * Sage talks to an agent with an account.
     *
     * The coach brief: she reads the sign-up profile before the first word,
     * remembers the agent's name, and picks up where the last conversation
     * left off. None of that exists for a stranger, so on a deployment with
     * accounts a live conversation starts signed in — and starts in the
     * agent's own workspace, so what gets built lands there.
     */
    let identity: { orgId: string; userId: string } | null = null;
    if (mode === 'live' && authReady().ok) {
      const allowed = await requires(headers, 'read');
      if (!allowed.ok) return { status: allowed.status, body: { error: allowed.error } };
      identity = allowed.identity;
    }
    const session = createSession(mode, body?.channel === 'voice' ? 'voice' : 'text');
    if (identity) {
      session.orgId = identity.orgId;
      session.owner = identity.userId;
      await seedDraft(identity.orgId, identity.userId, session.draft);
    }

    if (mode === 'demo') {
      session.history.push({ role: 'assistant', content: GREETING, at: Date.now() });
    } else {
      try {
        const { reply, runId } = await liveTurn(session, session.draft);
        session.history.push({ role: 'assistant', content: reply, at: Date.now() });
        if (runId) session.runIds.push(runId);
      } catch (err) {
        /**
         * Take their message back off the transcript.
         *
         * It was added before the model was asked, so a failure left it
         * there with no reply after it — and when they sent it again, as the
         * error tells them to, the Coach saw it twice. The screen keeps what
         * they typed; the conversation should not.
         */
        session.history.pop();
        throw err;
      }
    }
    return ok(view(session));
  }

  const match = /^\/api\/sessions\/([0-9a-f-]{36})(\/[a-z]+)?$/.exec(path);
  if (!match) return null;

  const action = match[2] ?? '';
  let session = await getSession(match[1]!);
  /**
   * The CRM does not expire under a signed-in agent.
   *
   * A session lasts an hour from its last use, and the CRM rides on one.
   * Seen: an agent came back to an open CRM tab, pressed Add lead, and was
   * told "That conversation has expired". For the CRM's own actions, a
   * signed-in agent's session is rebuilt from their account, under the same
   * id, so the tab they have open simply carries on.
   */
  if (!session && CRM_ACTIONS.has(action) && authReady().ok) {
    const identity = await identify(bearer(headers));
    const board = identity ? await boardFor(identity.orgId) : null;
    if (identity && board) {
      session = createSession('live', 'text', match[1]!);
      session.orgId = identity.orgId;
      session.owner = identity.userId;
      session.stage = 'built';
      session.board = board;
      await seedDraft(identity.orgId, identity.userId, session.draft).catch(() => {});
    }
  }
  if (!session) return bad('That conversation has expired. Start a new one.', 404);

  /**
   * A session that belongs to an account answers only to that account.
   *
   * Before a build a session is an anonymous conversation and its id is the
   * only key it needs. Once it is tied to an account it is a door into that
   * account's contacts, so the id alone is no longer enough.
   */
  if (session.owner && authReady().ok) {
    const identity = await identify(bearer(headers));
    if (!identity) return { status: 401, body: { error: 'Sign in to continue.' } };
    if (identity.orgId !== session.orgId) {
      return { status: 403, body: { error: 'That belongs to a different account.' } };
    }
  }

  // The account's lead form, when this conversation did not build one itself.
  if (session.mode === 'live' && !session.capture && !session.formKey && session.stage === 'built') {
    session.formKey = (await latestFormKey(session.orgId).catch(() => null)) ?? undefined;
  }

  if (action === '' && method === 'GET') return ok(view(session));

  if (action === '/turn' && method === 'POST') {
    const message = String(body?.message ?? '').trim();
    if (!message) return bad('Say something first.');
    session.history.push({ role: 'user', content: message, at: Date.now() });

    if (session.mode === 'demo') {
      const turn = scriptedTurn(session.scriptStep, session.scriptAttempt, message, session.draft);
      session.scriptStep = turn.nextStep;
      session.scriptAttempt = turn.nextAttempt;
      session.history.push({ role: 'assistant', content: turn.reply, at: Date.now() });
    } else {
      const before = JSON.stringify(session.draft.get().requested ?? null);
      const { reply, runId } = await liveTurn(session, session.draft);
      session.history.push({ role: 'assistant', content: reply, at: Date.now() });
      if (runId) session.runIds.push(runId);

      /**
       * The summary changed after it was approved, so the approval is stale.
       *
       * The owner asked Sage for a change after approving; building the old
       * plan anyway is exactly what they complained about. Nothing built is
       * touched — only an approval and a plan that no longer match.
       */
      const changed = JSON.stringify(session.draft.get().requested ?? null) !== before;
      if (changed && session.stage !== 'built') {
        session.approved = undefined;
        session.plan = undefined;
        session.stage = 'talking';
      }
    }
    return ok(view(session));
  }

  /**
   * Approving the Diagnosis.
   *
   * The owner's corrections are the version that counts. What comes back from
   * the browser is parsed by the real schema, not merged blindly, so a bad
   * edit is a validation error on the screen rather than a build on a guess.
   */
  if (action === '/diagnosis' && method === 'POST') {
    const parsed = Diagnosis.safeParse(body?.diagnosis);
    if (!parsed.success) {
      return ok({
        ok: false,
        problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    /**
     * What the screen did not send is taken from what Sage recorded.
     *
     * The summary screen used to leave goals and operations out of what it
     * submitted, so every approved diagnosis lost the owner's targets and
     * channels, and every dashboard came out with nothing to measure. Fixed on
     * the screen too; this makes it impossible for a client to lose them.
     */
    const recorded = session.draft.get() as { goals?: { targets?: unknown[] }; operations?: Record<string, unknown> };
    const goals = parsed.data.goals.targets.length || parsed.data.goals.twelveMonths
      ? parsed.data.goals
      : { ...parsed.data.goals, ...(recorded.goals ?? {}) };
    const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
    const operations: Record<string, unknown> = { ...(recorded.operations ?? {}) };
    for (const [k, v] of Object.entries(parsed.data.operations)) if (!empty(v)) operations[k] = v;
    session.approved = {
      ...parsed.data,
      goals: goals as typeof parsed.data.goals,
      operations: operations as typeof parsed.data.operations,
      requested: distinctSequenceNames(parsed.data.requested),
      // Sage's brief and the name workflows use are not on the summary form;
      // they come from the conversation.
      ...(parsed.data.handoff || (recorded as { handoff?: unknown }).handoff
        ? { handoff: (parsed.data.handoff ?? (recorded as { handoff?: Diagnosis['handoff'] }).handoff) as Diagnosis['handoff'] }
        : {}),
    };
    // A new approval means a new plan and a new build. The last build's
    // refusal is about a plan that no longer exists.
    session.plan = undefined;
    session.built = undefined;
    // entityType decides the SMS ceiling sequence.create enforces, so the org
    // has to carry the tier before /plan runs — not after the build.
    if (session.mode === 'live') await syncLiveOrg(session, parsed.data);
    session.stage = 'diagnosed';
    return ok({ ok: true, ...view(session) });
  }

  if (action === '/plan' && method === 'POST') {
    if (!session.approved) return bad('Approve the summary first.');
    const result =
      session.mode === 'demo'
        ? planWithPreview(session.approved)
        : await livePlan(session, session.approved);

    if (!result.ok || !result.plan) {
      return ok({ ok: false, errors: result.errors ?? ['The builder did not produce a valid plan'] });
    }
    session.plan = { plan: result.plan, lines: result.lines };
    session.stage = 'planned';
    return ok({ ok: true, ...view(session) });
  }

  if (action === '/build' && method === 'POST') {
    // Only guarded when auth is configured. Before that there is no identity
    // to check, and refusing everything would make the demo unusable — but a
    // configured deployment must not let a viewer rebuild the CRM.
    if (!session.plan || !session.approved) return bad('Approve the plan first.');
    if (authReady().ok) {
      const allowed = await requires(headers, 'build');
      if (!allowed.ok) return { status: allowed.status, body: { error: allowed.error } };

      /**
       * Build into the account, not into the conversation.
       *
       * The interview runs before anyone has signed in, on an org made for the
       * conversation. Building there would put the CRM somewhere no login
       * reaches: the owner's token names their own org, and the conversation
       * expires in an hour. So the session moves to the account's org here,
       * and the business details the owner confirmed go with it.
       */
      if (session.orgId !== allowed.identity.orgId) {
        session.orgId = allowed.identity.orgId;
        // Demo mode has no org row to update; its build is in memory.
        if (session.mode === 'live') await syncLiveOrg(session, session.approved);
      }
      session.owner = allowed.identity.userId;
    }
    const tier =
      session.approved.business.entityType === 'sole_proprietor' ? 'sole_proprietor' : 'standard';

    const result =
      session.mode === 'demo'
        ? await demoApply(session.orgId, tier, session.plan.plan, session.approved.business)
        : await liveApply(session, session.plan.plan);

    session.built = result;
    if (result.ok && session.mode === 'live') {
      // What was made, counted from the effects — the demo's in-memory
      // database reports this itself; the live executor did not, and the
      // "What exists now" card showed empty after a real build.
      const counts = new Map<string, number>();
      for (const e of result.effects) counts.set(e.entity, (counts.get(e.entity) ?? 0) + 1);
      session.built = {
        ...result,
        created: [...counts].map(([table, count]) => ({ table, count })),
        onHold: await registrationHold(session.orgId),
      } as typeof session.built;
    }
    if (result.ok) {
      session.stage = 'built';
      // Memory knows this one was built, not only handed over.
      const headline = session.approved?.recommendation?.headline;
      if (session.mode === 'live' && session.owner && headline) {
        await markBuilt(session.orgId, session.owner, headline).catch(() => {});
      }
      // The build made a pipeline; the board is that pipeline with something
      // in it. Without this the owner's last screen is a count of rows, which
      // is a receipt rather than a CRM.
      // Live mode reads the board the build actually wrote. boardFrom() seeds
      // two sample leads for the demo, and they appeared on a real owner's
      // new CRM as if they were people — found in the Chrome run.
      session.board =
        session.mode === 'live' ? ((await boardFor(session.orgId)) ?? boardFrom(session)) : boardFrom(session);
      // And it made a form. Publishing it here is what turns "a form was
      // created" into a URL a real lead can actually arrive through.
      publishForm(session);
    }
    // session.built, not result: it carries the counts and the texting hold.
    return ok({ ok: result.ok, ...view(session), built: session.built });
  }

  /**
   * The board.
   *
   * In live mode this reads the database the build wrote to. It used to be
   * assembled from the plan's own arguments and held in memory, seeded with
   * two invented leads — so a build created pipelines and stages in Postgres
   * that nothing ever read, under a screen that looked like a working CRM and
   * emptied itself when the session expired.
   *
   * Demo mode keeps the in-memory board, because demo mode has no database by
   * design. The shape returned is identical, so the screen does not know or
   * care which it is looking at.
   */
  if (action === '/leads' && method === 'GET') {
    if (session.mode === 'live') {
      const board = await boardFor(session.orgId);
      if (!board) return bad('Nothing is built yet.', 409);
      return ok(board);
    }
    if (!session.board) return bad('Nothing is built yet.', 409);
    return ok(session.board);
  }

  if (action === '/leads' && method === 'POST') {
    const name = String(body?.name ?? '').trim();
    const contact = String(body?.contact ?? '').trim();
    if (!name) return bad('A lead needs a name.');

    if (session.mode === 'live') {
      /**
       * The owner's word that this person agreed, recorded as exactly that.
       *
       * The row says who asserted it and when, so it is evidence of what the
       * owner claimed rather than a forged opt-in. One row per channel and
       * kind: follow-up is sent as marketing, reminders as transactional.
       */
      const agreed = (body?.agreed ?? {}) as { sms?: boolean; email?: boolean };
      const at = Date.now();
      const consents = (['sms', 'email'] as const)
        .filter((channel) => agreed[channel] === true)
        .flatMap((channel) =>
          (['marketing', 'transactional'] as const).map((kind) => ({
            channel,
            kind,
            granted: true,
            source: 'manual:owner_attested',
            textShown: `Recorded by the account owner: this person agreed to be contacted by ${channel === 'sms' ? 'text message' : 'email'}.`,
            at,
          })),
        );
      // Two rows: the person, and their position in a pipeline. See crm.ts.
      const phone = String(body?.phone ?? '').trim();
      const email = String(body?.email ?? '').trim();
      const added = await addLead(session.orgId, {
        name,
        contact,
        ...(phone ? { phone } : {}),
        ...(email ? { email } : {}),
        source: 'manual',
        ...(consents.length ? { consents } : {}),
        ...(body?.custom && typeof body.custom === 'object' ? { custom: body.custom as Record<string, unknown> } : {}),
        ...(body?.onPipeline === false ? { onPipeline: false } : {}),
      });
      if (!added.ok) return bad(added.error, added.error === 'Nothing is built yet.' ? 409 : 400);
      const board = await boardFor(session.orgId);
      return board ? ok(board) : bad('Nothing is built yet.', 409);
    }

    if (!session.board) return bad('Nothing is built yet.', 409);
    const lead: Lead = {
      id: randomUUID(),
      name,
      contact,
      // New leads land in the first stage of the pipeline that was built.
      stage: session.board.stages[0] ?? 'New',
      sample: false,
      createdAt: Date.now(),
    };
    session.board.leads.unshift(lead);
    return ok(session.board);
  }

  /**
   * The downline roster and the dashboard.
   *
   * Both were built into Postgres and read by nothing, which for a team leader
   * meant their diagnosed problem — contract levels and CE tracked by memory —
   * produced a table they could not look at.
   *
   * Live only. Demo mode has no database, and inventing a roster there would
   * be showing a prospect data that does not exist.
   */
  if (action === '/team' && method === 'GET') {
    if (session.mode !== 'live') return bad('Team tracking needs live mode.', 409);
    const team = await teamFor(session.orgId);
    return team ? ok({ members: team }) : bad('Team tracking is not set up.', 409);
  }

  /**
   * The sends that come round, and who each one reaches.
   *
   * Read live rather than off the plan, for the reason the board is: the
   * number that matters is how many people are in the group TODAY, and that
   * changes every time somebody becomes a client. A recurring send is also
   * the one piece of provisioning whose mistake is invisible until the day it
   * fires, so it is worth a screen before then.
   */
  if (action === '/schedule' && method === 'GET') {
    if (session.mode !== 'live') return bad('The schedule needs live mode.', 409);
    return ok(await scheduleFor(session.orgId));
  }

  /**
   * Adding to the roster, or correcting it.
   *
   * The roster was written once at build time and never again, so a team
   * leader who recruited somebody in November had nowhere to put them. An id
   * in the body corrects; no id adds.
   */
  if (action === '/team' && method === 'POST') {
    if (session.mode !== 'live') return bad('Team tracking needs live mode.', 409);

    const saved = await saveTeamMember(session.orgId, {
      id: body?.id ? String(body.id) : undefined,
      name: String(body?.name ?? ''),
      contractLevel: body?.contractLevel === undefined ? null : String(body.contractLevel),
      overridePoints:
        body?.overridePoints === '' || body?.overridePoints === undefined || body?.overridePoints === null
          ? null
          : Number(body.overridePoints),
      statesLicensed: Array.isArray(body?.statesLicensed)
        ? body.statesLicensed.map(String)
        : String(body?.statesLicensed ?? '')
            .split(/[,\s]+/)
            .filter(Boolean),
      ceDueOn: body?.ceDueOn ? String(body.ceDueOn) : null,
      chargebackExposureUsd: Number(body?.chargebackExposureUsd ?? 0),
      status: body?.status === 'inactive' || body?.status === 'onboarding' ? body.status : 'active',
    });
    if (!saved.ok) return bad(saved.error);

    const team = await teamFor(session.orgId);
    return ok({ members: team ?? [] });
  }

  /**
   * Today's numbers, typed in by the owner.
   *
   * WFG has no API, so this is where the dashboard's readings come from. Two
   * of them a week apart is all the signals need to say whether somebody is
   * on pace. Snapshots are append-only in the database, so a correction is a
   * new reading rather than a rewrite.
   */
  if (action === '/target' && method === 'POST') {
    if (session.mode !== 'live') return bad('The dashboard needs live mode.', 409);
    const set = await setTarget(session.orgId, {
      key: body?.key,
      label: String(body?.label ?? ''),
      target: body?.target,
      deadline: body?.deadline ?? null,
    });
    if (!set.ok) return bad(set.error);
    const view = await dashboardFor(session.orgId);
    return view ? ok(view) : bad('No dashboard was built.', 409);
  }

  if (action === '/snapshot' && method === 'POST') {
    if (session.mode !== 'live') return bad('The dashboard needs live mode.', 409);

    const metrics = body?.metrics;
    if (!metrics || typeof metrics !== 'object') return bad('Nothing to record.');

    const recorded = await recordSnapshot(session.orgId, metrics as Record<string, unknown>);
    if (!recorded.ok) return bad(recorded.error);

    const view = await dashboardFor(session.orgId);
    return view ? ok(view) : bad('No dashboard was built.', 409);
  }

  if (action === '/dashboard' && method === 'GET') {
    if (session.mode !== 'live') return bad('The dashboard needs live mode.', 409);
    const view = await dashboardFor(session.orgId);
    return view ? ok(view) : bad('No dashboard was built.', 409);
  }

  /**
   * Meetings.
   *
   * Live only, and not because of a policy — an appointment is rows in
   * Postgres and the reminders that count backwards from it are more rows.
   * Demo mode has no database, and a booking screen that forgot everything
   * when the session expired would be the same lie the board used to tell.
   *
   * Every one of these returns the whole list back, so the screen replaces its
   * state rather than patching it. Reminders move, get cancelled and disappear
   * as a side effect of these calls, and a screen that tried to guess which
   * ones would be wrong the first time somebody moved a meeting past one.
   */
  if (action === '/appointments' && method === 'GET') {
    if (session.mode !== 'live') return bad('Appointments need live mode.', 409);
    return ok({ appointments: await appointmentsFor(session.orgId) });
  }

  if (action === '/appointments' && method === 'POST') {
    if (session.mode !== 'live') return bad('Appointments need live mode.', 409);

    const leadId = String(body?.leadId ?? '');
    const startsAt = String(body?.startsAt ?? '');
    if (!leadId) return bad('Say who the meeting is with.');
    if (!startsAt) return bad('Say when.');

    // The board hands out opportunity ids; anything that messages a person
    // needs their contact id. Crossed here, server-side, so the screen never
    // has to hold an id it has no other use for.
    const contact = await contactForLead(session.orgId, leadId);
    if (!contact) return bad('That lead is not on the board.', 404);

    const booked = await bookAppointment(session.orgId, {
      contactId: contact.id,
      startsAt,
      kind: String(body?.kind ?? '').trim() || 'call',
      ...(String(body?.location ?? '').trim() ? { location: String(body.location).trim() } : {}),
    });
    if (!booked.ok) return bad(booked.error);

    return ok({ appointments: await appointmentsFor(session.orgId), reminders: booked.reminders });
  }

  if (action === '/reschedule' && method === 'POST') {
    if (session.mode !== 'live') return bad('Appointments need live mode.', 409);

    const moved = await rescheduleAppointment(
      session.orgId,
      String(body?.appointmentId ?? ''),
      String(body?.startsAt ?? ''),
    );
    if (!moved.ok) return bad(moved.error ?? 'Could not move that meeting.');

    return ok({ appointments: await appointmentsFor(session.orgId), moved: moved.moved });
  }

  if (action === '/mark' && method === 'POST') {
    if (session.mode !== 'live') return bad('Appointments need live mode.', 409);

    const status = String(body?.status ?? '');
    if (status !== 'showed' && status !== 'no_show' && status !== 'cancelled') {
      return bad('That is not something a meeting can be marked.');
    }

    const marked = await markAppointment(session.orgId, String(body?.appointmentId ?? ''), status);
    if (!marked.ok) return bad(marked.error ?? 'Could not mark that meeting.');

    return ok({
      appointments: await appointmentsFor(session.orgId),
      cancelledReminders: marked.cancelledReminders,
    });
  }

  if (action === '/move' && method === 'POST') {
    const to = String(body?.stage ?? '');
    const leadId = String(body?.leadId ?? '');

    if (session.mode === 'live') {
      const moved = await moveLead(session.orgId, leadId, to);
      if (!moved.ok) return bad(moved.error ?? 'Could not move that lead.', 400);
      const board = await boardFor(session.orgId);
      return board ? ok(board) : bad('Nothing is built yet.', 409);
    }

    if (!session.board) return bad('Nothing is built yet.', 409);
    const lead = session.board.leads.find((l) => l.id === leadId);
    if (!lead) return bad('No such lead.', 404);
    if (!session.board.stages.includes(to)) return bad('That stage is not on this board.');
    lead.stage = to;
    return ok(session.board);
  }

  return null;
}

/**
 * The board a build produced.
 *
 * Stages are read back off the plan that actually ran, not written here — so
 * the board is the pipeline the owner approved, whatever the Coach chose to
 * call its stages.
 */
function boardFrom(session: Session): Board {
  const created = session.plan?.plan.actions.find((a) => a.actionId === 'pipeline.create');
  const input = (created?.input ?? {}) as { name?: string; stages?: string[] };
  const stages = input.stages?.length ? input.stages : ['New', 'Contacted', 'Appointment set', 'Placed'];

  return {
    pipeline: input.name ?? 'New leads',
    stages,
    // Two seeded rows, clearly labelled, so the board shows its shape on the
    // first visit instead of being an empty grid.
    leads: [
      {
        id: randomUUID(),
        name: 'Priya Patel',
        contact: '(555) 012-8890',
        stage: stages[1] ?? stages[0]!,
        sample: true,
        createdAt: Date.now(),
      },
      {
        id: randomUUID(),
        name: 'Jordan Smith',
        contact: 'jordan@example.com',
        stage: stages[0]!,
        sample: true,
        createdAt: Date.now(),
      },
    ],
  };
}

/** What the browser is allowed to know about a session. */
function view(session: Session) {
  const check = session.draft.validate();
  const draft = session.draft.get() as Record<string, unknown>;
  const confidence = (draft.confidence ?? {}) as Record<string, string>;

  /**
   * The diagnosis and the build, side by side.
   *
   * This is the sentence the whole product is making — "you said this is what's
   * wrong, so this is what I'm building" — so it is computed here and shown on
   * screen rather than left implicit in a list of actions. Both halves come
   * from the same Diagnosis, so it cannot flatter the build.
   */
  const pains = PainPoint.array().safeParse(draft.painPoints ?? []);
  const wanted = Requested.safeParse(draft.requested ?? {});
  const remedies =
    pains.success && wanted.success ? remedyLines(pains.data, wanted.data) : [];

  return {
    id: session.id,
    mode: session.mode,
    stage: session.stage,
    channel: session.channel,
    history: session.history,
    draft,
    // Handed off is complete. The business details that full validation
    // also wants are the Builder's to collect on the summary screen, so
    // waiting for them hid the summary button after every handoff.
    complete: check.ok || Boolean((draft as { recommendation?: { headline?: string } }).recommendation?.headline),
    missing: check.ok ? [] : check.problems,
    // Anything the Coach was not sure about becomes a question on screen
    // rather than a silently wrong build.
    needsConfirmation: check.ok
      ? fieldsNeedingConfirmation(check.value)
      : Object.entries(confidence)
          .filter(([, c]) => c !== 'high')
          .map(([p]) => p)
          .sort(),
    // What is wrong, and what is being built for each thing that is wrong.
    remedies,
    approved: session.approved ?? null,
    // What they asked for, numbered; what is switched on so it works, apart.
    plan: session.plan ? describePlan(session.plan.plan).asked : null,
    planSupport: session.plan ? describePlan(session.plan.plan).support : [],
    // The wording itself, so the owner approves the messages and not only a
    // count of them (WFB-RUL-011: copy goes out with the owner's approval).
    planMessages:
      session.plan?.plan.actions
        .filter((a) => a.actionId === 'sequence.create')
        .map((a) => {
          const input = a.input as {
            name: string;
            channel: 'sms' | 'email';
            steps?: { waitHours: number; audience?: 'contact' | 'owner'; subject?: string; body: string }[];
          };
          let hours = 0;
          return {
            name: input.name,
            channel: input.channel,
            steps: (input.steps ?? []).map((s) => {
              hours += s.waitHours;
              return { day: Math.round((hours / 24) * 10) / 10, audience: s.audience ?? 'contact', subject: s.subject ?? null, body: s.body };
            }),
          };
        }) ?? [],
    built: session.built ?? null,
    board: session.board ?? null,
    // The public URL for the form the build produced, so the owner can send
    // a real lead through it rather than take our word for it.
    formUrl: session.capture ? `/f/${session.capture.key}` : session.formKey ? `/f/${session.formKey}` : null,
    runIds: session.runIds,
  };
}
