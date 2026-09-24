import { randomBytes } from 'node:crypto';
import { withOrg } from '@monabright/db';
import { SpendCapReached } from '@monabright/agents';
import { getSession, type Session } from './sessions.js';
import { baseUrl, coachReply, forSpeech, latestCallerTurn, type VoiceReply } from './voice.js';

/**
 * Sage, out loud, in the browser.
 *
 * The Vapi Web SDK runs in the page and owns exactly what a browser is bad at:
 * the microphone, voice activity detection, barge-in, Deepgram for hearing and
 * ElevenLabs for speaking. It does not own the conversation. Vapi is pointed at
 * this server as a "custom LLM", so a spoken browser turn runs the same
 * runCoachTurn, the same system prompt, the same tools and the same
 * DiagnosisDraft as a typed one — the rule the phone channel already follows in
 * voice.ts.
 *
 * Three things make this different from the phone channel, and each one is a
 * consequence of the counterpart being a browser rather than Vapi's own
 * telephony:
 *
 *   1. **The assistant is handed to the browser, so it may not contain a
 *      secret.** The phone assistant carries `server.secret`; this one carries
 *      no `server` block at all. What authenticates a turn instead is a
 *      192-bit token embedded in the custom-LLM URL, minted per session and
 *      expiring in half an hour. It grants one thing — run turns on this one
 *      conversation — and nothing else.
 *
 *   2. **Minutes cost money, so they are billed against the same cap as
 *      tokens.** A finished call writes an agent_runs row like any model call
 *      does, which means ORG_DAILY_USD_CAP covers voice and text with one
 *      number. The client's requirement was to control credits, not to control
 *      one kind of credit.
 *
 *   3. **Silence is worse on voice than on screen.** A Coach turn is a tool
 *      loop and takes seconds. The reply streams, and a short backchannel goes
 *      out first if the turn is running long, so the caller is never left
 *      listening to nothing.
 */

// ---------------------------------------------------------------- settings

/** Vapi platform + Deepgram + ElevenLabs, per minute. Approximate, and meant to be. */
const DEFAULT_USD_PER_MINUTE = 0.1;

/** A browser tab left open is pure burn, so this is shorter than the phone's. */
const DEFAULT_MAX_SECONDS = 600;

/** Long enough that a quick turn never gets one; short enough to cover a slow one. */
const BACKCHANNEL_AFTER_MS = 1200;

/** Proxies drop a quiet connection. Vapi should never be the one to give up first. */
const KEEPALIVE_MS = 5000;

const GRANT_TTL_MS = 30 * 60 * 1000;

function num(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const maxCallSeconds = (): number =>
  Math.round(num('VAPI_MAX_CALL_SECONDS', DEFAULT_MAX_SECONDS));
export const usdPerMinute = (): number => num('VAPI_USD_PER_MINUTE', DEFAULT_USD_PER_MINUTE);

/**
 * What the browser voice channel needs before it can be offered.
 *
 * VAPI_API_KEY is deliberately absent: nothing here calls Vapi's REST API. The
 * assistant is sent inline from this file, so the configuration lives in the
 * repo and moves with a deploy rather than being edited in a dashboard.
 */
export function voiceWebReady(): { ok: boolean; missing: string[] } {
  const missing = ['VAPI_PUBLIC_KEY', 'PUBLIC_BASE_URL'].filter((k) => !process.env[k]);
  return { ok: missing.length === 0, missing };
}

// ------------------------------------------------------------------ grants

interface Grant {
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
  /** Set once the call has been priced, so a retried end cannot bill twice. */
  billedAt?: number;
  /**
   * Set when the call ends. A closed grant can no longer run a turn, but it can
   * still receive Vapi's account of how the call went.
   *
   * Deleting it outright was the obvious move and it was wrong: Vapi's
   * end-of-call report arrives a moment after the socket closes, so revoking
   * the token on hang-up threw away the one explanation of what happened. It
   * expires on its own soon enough.
   */
  closedAt?: number;
}

/** token -> grant. Lookup is O(1); expiry is checked on read, not by a scan. */
const grants = new Map<string, Grant>();
let lastSweep = 0;

/**
 * Drop expired grants.
 *
 * Only ever called on mint, and at most once a minute, so the cost of keeping
 * the map clean is paid on the rare path rather than on every spoken turn.
 */
function sweep(now: number): void {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [token, grant] of grants) {
    // Expiry only. Whether the session is still there is asked on use,
    // where the answer can be awaited; a grant that outlives its session by
    // a minute grants nothing, because the lookup below refuses it.
    if (grant.expiresAt <= now) grants.delete(token);
  }
}

function mint(session: Session): { token: string; expiresAt: number } {
  const now = Date.now();
  sweep(now);
  // 24 bytes. Guessing one is not a threat model anybody needs to worry about.
  const token = randomBytes(24).toString('hex');
  const expiresAt = now + GRANT_TTL_MS;
  grants.set(token, { sessionId: session.id, issuedAt: now, expiresAt });
  return { token, expiresAt };
}

/**
 * The session a token speaks for.
 *
 * `live` is the default and is what a spoken turn needs: a grant that has not
 * expired and whose call has not ended. Vapi's webhook passes `live: false`,
 * because a report about a finished call is exactly what a closed grant is for.
 */
async function resolve(
  token: string,
  { live = true }: { live?: boolean } = {},
): Promise<{ session: Session; grant: Grant } | null> {
  const grant = grants.get(token);
  if (!grant) return null;
  if (grant.expiresAt <= Date.now()) {
    grants.delete(token);
    return null;
  }
  if (live && grant.closedAt) return null;

  const session = await getSession(grant.sessionId);
  if (!session) {
    grants.delete(token);
    return null;
  }
  return { session, grant };
}

// ------------------------------------------------------------------- voice

/**
 * A voice that needs no account of its own.
 *
 * Vapi ships its own voices, billed inside its platform rate, so this works on
 * a bare Vapi account with nothing else signed up for.
 */
const BUILT_IN_VOICE = 'Clara';

/**
 * What Sage sounds like.
 *
 * The architecture note names ElevenLabs, and ElevenLabs is still what you get
 * by setting VAPI_VOICE_PROVIDER=11labs. It is not the default, because it is
 * not free: it needs an ElevenLabs key added under Providers in the Vapi
 * dashboard, and without one Vapi cannot start the pipeline and the call is
 * ejected before the first word — which is exactly the failure this function
 * exists to stop being the out-of-the-box experience.
 *
 * When ElevenLabs is chosen, a Vapi voice is attached as a fallback. A missing
 * credential should cost you the nicer voice, not the conversation.
 */
function webVoice(): Record<string, unknown> {
  const builtIn = {
    provider: 'vapi',
    voiceId: process.env.VAPI_WEB_VOICE_ID ?? BUILT_IN_VOICE,
  };

  if ((process.env.VAPI_VOICE_PROVIDER ?? 'vapi') !== '11labs') return builtIn;

  return {
    provider: '11labs',
    // Not "rachel": Vapi's ElevenLabs voice list is burt, marissa, andrea,
    // sarah, phillip, steve, joseph, myra, paula, ryan, drew, paul, mrb,
    // matilda, mark — or any id present in your own 11Labs library. A name
    // that is in neither is a "voice not found" and a dead call.
    voiceId: process.env.VAPI_WEB_VOICE_ID ?? process.env.ELEVENLABS_VOICE_ID ?? 'sarah',
    stability: 0.5,
    similarityBoost: 0.75,
    fallbackPlan: { voices: [{ provider: 'vapi', voiceId: BUILT_IN_VOICE }] },
  };
}

// --------------------------------------------------------------- assistant

/**
 * The assistant Vapi runs for a browser call.
 *
 * Sent inline from here rather than created in Vapi's dashboard, for the same
 * reason the phone assistant is: the voice agent is defined in this repo and
 * changes with a deploy. Every field below is safe to hand to a browser —
 * there is no `server` block and no secret, by design. Read the comment at the
 * top of this file before adding one.
 */
export function webAssistant(token: string, greeting: string): Record<string, unknown> {
  return {
    name: 'Sage',
    // Spoken before any model is called, so the page is never met by silence.
    // This is the Coach's real opening line, already on the transcript.
    firstMessage: greeting,
    transcriber: { provider: 'deepgram', model: 'nova-2', language: 'en', smartFormat: true },
    voice: webVoice(),
    model: {
      // Vapi appends /chat/completions to this url. The token in the path is
      // what authorises the turn.
      provider: 'custom-llm',
      url: `${baseUrl()}/api/voice/s/${token}`,
      model: 'monabright-coach',
    },
    /**
     * Where Vapi reports how the call ended.
     *
     * Without this we only ever learned that a call stopped, never why — the
     * page saw a Daily ejection and the best anyone could do was guess at the
     * microphone. Vapi knows the real reason (a provider credential it does not
     * have, an unreachable custom-LLM, a pipeline error) and will say so.
     *
     * It carries no `secret`, unlike the phone assistant, because this object is
     * handed to a browser. The token already in the path is the credential, and
     * it grants exactly what the LLM endpoint grants: this one conversation.
     */
    server: { url: `${baseUrl()}/api/voice/s/${token}/webhook` },
    // A coaching conversation is not an IVR, but a browser tab is not a phone
    // call either: someone who walks away should stop costing money.
    silenceTimeoutSeconds: 20,
    maxDurationSeconds: maxCallSeconds(),
    endCallPhrases: ['goodbye', 'bye for now', 'talk soon'],
  };
}

/**
 * Vapi's own account of the call: POST /api/voice/s/:token/webhook.
 *
 * Only the reason is kept. Everything else Vapi sends about a browser call we
 * already have from the page, and storing a second copy of a transcript is a
 * second place to leak it from.
 *
 * Unknown message types are acknowledged rather than rejected — Vapi adds event
 * types over time, and a 500 on one of them turns a working call into a failed
 * one.
 */
export async function webWebhook(token: string, body: any): Promise<VoiceReply> {
  const found = await resolve(token, { live: false });
  if (!found) return { status: 401, body: { error: 'Unknown or expired voice session.' } };

  const message = body?.message ?? {};
  const type = String(message.type ?? '');
  const reason =
    typeof message.endedReason === 'string'
      ? message.endedReason
      : typeof message.status === 'string' && message.status === 'ended'
        ? 'ended'
        : null;

  if (reason) {
    found.session.endedReason = reason;
    // Logged, because this is the one fact that turns "the call did not work"
    // into something anybody can act on.
    console.info(`[voice] call for session ${found.session.id} ended: ${reason}`);
  }

  return { status: 200, body: { ok: true, type: type || 'unknown' } };
}

// -------------------------------------------------------------------- cost

/**
 * What has been spent today, and against which ceiling.
 *
 * The deployment total is what matters here: a browser call is placed by an
 * anonymous session with a brand-new org_id, so its own org has always spent
 * nothing. Checking only that would have let every visitor open a fresh $2 of
 * headroom just by reloading the page.
 */
async function spentToday(orgId: string): Promise<{ spent: number; cap: number }> {
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  const deploymentCap = Number(process.env.DAILY_USD_CAP ?? '0');
  const orgCap = Number(process.env.ORG_DAILY_USD_CAP ?? '0');

  return withOrg(orgId, async (db) => {
    const p_since = since.toISOString();

    const ceilings: { spent: number; cap: number }[] = [];
    if (deploymentCap > 0) {
      ceilings.push({
        spent: Number((await db.rpcAcrossOrgs<number>('spend_since_all', { p_since })) ?? 0),
        cap: deploymentCap,
      });
    }
    if (orgCap > 0) {
      ceilings.push({
        spent: Number((await db.rpcForOrg<number>('agent_spend_since', { p_since })) ?? 0),
        cap: orgCap,
      });
    }
    if (!ceilings.length) return { spent: 0, cap: 0 };

    // Report whichever is nearest to being breached, so the number shown on the
    // page is the constraint that will actually stop the next call.
    return ceilings.reduce((a, b) => (b.spent / b.cap > a.spent / a.cap ? b : a));
  });
}

export interface VoiceGrant {
  publicKey: string;
  assistant: Record<string, unknown>;
  expiresAt: number;
  maxSeconds: number;
  usdPerMinute: number;
  /** What today has cost so far, and the ceiling. Shown, not only enforced. */
  spentTodayUsd: number;
  capUsd: number;
}

/**
 * Permission to start a browser call.
 *
 * The cap is checked here as well as inside runAgent, and that is not
 * redundant: runAgent stops the Coach from answering, but by then Vapi has
 * already connected and started charging for minutes. Refusing before the call
 * opens is the difference between a capped bill and a capped bill plus wasted
 * audio.
 */
export async function grantWebCall(
  sessionId: string,
): Promise<{ ok: true; grant: VoiceGrant } | { ok: false; status: number; error: string }> {
  const ready = voiceWebReady();
  if (!ready.ok) {
    return {
      ok: false,
      status: 409,
      error: `Browser voice needs ${ready.missing.join(', ')} in .env.local`,
    };
  }

  const session = await getSession(sessionId);
  if (!session) {
    return { ok: false, status: 404, error: 'That conversation has expired. Start a new one.' };
  }

  let cap = 0;
  let spent = 0;
  if (session.mode === 'live') {
    ({ spent, cap } = await spentToday(session.orgId));
    if (cap > 0 && spent >= cap) {
      return {
        ok: false,
        status: 402,
        error:
          `Today's spend cap is reached (${spent.toFixed(2)} of ${cap.toFixed(2)}). ` +
          `Sage can still talk using the browser's own voice, which costs nothing.`,
      };
    }
  }

  const greeting = [...session.history].reverse().find((t) => t.role === 'assistant')?.content ?? '';
  const { token, expiresAt } = mint(session);
  session.channel = 'voice';

  return {
    ok: true,
    grant: {
      publicKey: process.env.VAPI_PUBLIC_KEY!,
      assistant: webAssistant(token, greeting),
      expiresAt,
      maxSeconds: maxCallSeconds(),
      usdPerMinute: usdPerMinute(),
      spentTodayUsd: spent,
      capUsd: cap,
    },
  };
}

/**
 * The call is over; price it.
 *
 * The duration comes from the browser, which is not a trustworthy source, so it
 * is clamped twice: to the assistant's own hard limit, and to how long the
 * grant has actually existed. A minute cannot be claimed that could not have
 * been spent.
 */
export async function endWebCall(
  sessionId: string,
  reportedSeconds: number,
): Promise<{ ok: boolean; seconds: number; costUsd: number; endedReason: string | null }> {
  const session = await getSession(sessionId);
  if (!session) return { ok: false, seconds: 0, costUsd: 0, endedReason: null };

  const entry = [...grants].find(([, g]) => g.sessionId === sessionId);
  const grant = entry?.[1];
  const elapsed = grant ? (Date.now() - grant.issuedAt) / 1000 + 5 : 0;
  const seconds = Math.max(
    0,
    Math.min(Number.isFinite(reportedSeconds) ? reportedSeconds : 0, maxCallSeconds(), elapsed),
  );
  const costUsd = Number(((seconds / 60) * usdPerMinute()).toFixed(6));

  const billable = session.mode === 'live' && grant !== undefined && !grant.billedAt && seconds > 0;
  if (grant) {
    grant.billedAt = Date.now();
    // Closed, not deleted: no further turn can run on it, but Vapi's
    // end-of-call report still has somewhere to land. See Grant.closedAt.
    grant.closedAt = Date.now();
  }

  session.endedAt = Date.now();

  // Demo sessions have no org row to hang a cost on, and nothing was spent on a
  // model either — recording zero-dollar rows would only dilute the average.
  if (!billable) {
    return {
      ok: true,
      seconds,
      costUsd: session.mode === 'live' ? costUsd : 0,
      endedReason: session.endedReason ?? null,
    };
  }

  await withOrg(session.orgId, (db) =>
    db.insert('agent_runs', {
      // Not a model call, but it is spend against the same org on the same day,
      // and agent_spend_since sums this table. One budget, both kinds of cost.
      agent: 'voice',
      channel: 'voice',
      model: 'vapi-web',
      cost_usd: costUsd,
      latency_ms: Math.round(seconds * 1000),
      status: 'ok',
    }),
  );

  return { ok: true, seconds, costUsd, endedReason: session.endedReason ?? null };
}

// ---------------------------------------------------------------- the turn

const BACKCHANNEL = ['Mm-hm.', 'Right.', 'Okay.', 'Got it.'];

/**
 * The custom-LLM endpoint: POST /api/voice/s/:token/chat/completions.
 *
 * Answers in OpenAI's shape because that is the contract Vapi speaks. Nothing
 * behind it is OpenAI — the words come from the Coach.
 *
 * The response streams for one reason: runCoachTurn is a tool loop and takes
 * seconds, and on a voice channel those seconds are silence. Tokens are still
 * not streamed — the final wording is not known until the loop ends — but the
 * connection opens immediately, stays alive, and carries a short backchannel if
 * the turn runs past the point where a person would have said something.
 */
export async function webCompletion(token: string, body: any): Promise<VoiceReply> {
  const found = await resolve(token);
  if (!found) {
    return { status: 401, body: { error: 'That voice session has expired. Start a new one.' } };
  }
  const { session } = found;
  const spoken = latestCallerTurn(body?.messages);

  const id = `chatcmpl_${session.id}`;
  const created = Math.floor(Date.now() / 1000);
  const model = 'monabright-coach';

  return {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
    async stream(write) {
      const chunk = (delta: unknown, finish: string | null = null) =>
        write(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );

      const work = coachReply(session, spoken);
      let opened = false;

      const backchannel = setTimeout(() => {
        opened = true;
        const word = BACKCHANNEL[Math.floor(Math.random() * BACKCHANNEL.length)]!;
        chunk({ role: 'assistant', content: `${word} ` });
      }, BACKCHANNEL_AFTER_MS);
      const alive = setInterval(() => write(': keep-alive\n\n'), KEEPALIVE_MS);

      let text: string;
      try {
        // ElevenLabs reads what it is given, so what it is given is prose.
        text = forSpeech(await work);
      } catch (err) {
        text = spokenFailure(session, err);
      } finally {
        clearTimeout(backchannel);
        clearInterval(alive);
      }

      chunk(opened ? { content: text } : { role: 'assistant', content: text });
      chunk({}, 'stop');
      write('data: [DONE]\n\n');
    },
  };
}

/**
 * What Sage says when the turn failed.
 *
 * A dead stream would leave Vapi waiting and the caller listening to nothing,
 * so a failure still has to come out as a sentence. The cap gets its own
 * wording and marks the session, which is how the page knows to hang up rather
 * than wait for a question that is not coming.
 */
function spokenFailure(session: Session, err: unknown): string {
  if (err instanceof SpendCapReached) {
    session.endedReason = 'spend_cap';
    return (
      "We've reached today's usage limit for this workspace, so I have to stop here. " +
      "Everything you've told me is saved — you can pick this up tomorrow, or carry on by typing."
    );
  }
  session.endedReason = 'error';
  console.error(`Voice turn failed for session ${session.id}:`, err);
  return 'Sorry — something went wrong on my end. Give me a moment, or carry on by typing.';
}
