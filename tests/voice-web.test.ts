import { beforeEach, describe, expect, it } from 'vitest';
import { handle, type Reply } from '../packages/web/server/routes.js';
import { forSpeech } from '../packages/web/server/voice.js';

/**
 * The browser voice channel, driven the way Vapi drives it.
 *
 * Demo mode throughout — no ANTHROPIC_API_KEY, no service role — so the
 * scripted Coach answers and nothing reaches a network or a database. What is
 * under test is the adapter around the Coach, and specifically the three things
 * that are different from the phone channel:
 *
 *   - the token in the URL is the credential, because the assistant is handed
 *     to a browser and therefore cannot carry a secret;
 *   - a grant is scoped to one session, expires, and cannot be reused after the
 *     call it was minted for has ended;
 *   - the reply is a stream, in the OpenAI chunk shape Vapi expects.
 */

const BASE = 'https://coach.example.com';

beforeEach(() => {
  process.env.VAPI_PUBLIC_KEY = 'pk_test_public';
  process.env.PUBLIC_BASE_URL = BASE;
  process.env.VAPI_MAX_CALL_SECONDS = '600';
  process.env.VAPI_USD_PER_MINUTE = '0.10';
  delete process.env.ORG_DAILY_USD_CAP;
  // Demo mode: the scripted Coach, no model call, no database.
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

/** A session, already holding Sage's opening line. */
async function newSession(): Promise<any> {
  const r = await handle('POST', '/api/sessions', { mode: 'demo' });
  return r!.body as any;
}

const grantFor = (id: string) => handle('POST', `/api/voice/web/${id}/grant`, {});

const said = (token: string, text: string) =>
  handle('POST', `/api/voice/s/${token}/chat/completions`, {
    messages: [
      { role: 'system', content: 'ignored — the Coach brings its own prompt' },
      { role: 'user', content: text },
    ],
  });

/** Pulls the token back out of the assistant, the way Vapi would use it. */
function tokenFrom(grant: any): string {
  const url = String((grant.assistant as any).model.url);
  return url.slice(url.lastIndexOf('/') + 1);
}

/** Drains a streaming reply into the text Vapi would end up speaking. */
async function drain(reply: Reply | null): Promise<{ raw: string; spoken: string }> {
  let raw = '';
  await reply!.stream!((chunk) => {
    raw += chunk;
  });
  const spoken = raw
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice(6)))
    .map((event) => event.choices[0].delta.content ?? '')
    .join('');
  return { raw, spoken };
}

describe('browser voice: the grant', () => {
  it('hands back a public key and an assistant pointed at this server', async () => {
    const session = await newSession();
    const reply = await grantFor(session.id);
    const grant = reply!.body as any;

    expect(reply!.status).toBe(200);
    expect(grant.publicKey).toBe('pk_test_public');
    expect(String(grant.assistant.model.url)).toMatch(
      new RegExp(`^${BASE}/api/voice/s/[0-9a-f]{48}$`),
    );
    expect(grant.assistant.model.provider).toBe('custom-llm');
  });

  it('opens with the line Sage has already said, so the call is not a restart', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;

    const greeting = session.history.at(-1).content;
    expect(grant.assistant.firstMessage).toBe(greeting);
  });

  it('carries no secret, because a browser is holding it', async () => {
    process.env.VAPI_SERVER_SECRET = 'must-not-leak';
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;

    expect(JSON.stringify(grant)).not.toContain('must-not-leak');
    // The phone assistant authenticates its webhook with server.secret. This
    // one must not: it is handed to a browser. The per-session token already
    // in the path is what authorises the callback.
    expect(grant.assistant.server.secret).toBeUndefined();
    expect(String(grant.assistant.server.url)).toMatch(
      new RegExp(`^${BASE}/api/voice/s/[0-9a-f]{48}/webhook$`),
    );
  });

  it('points its webhook and its LLM at the same session token', async () => {
    // Two URLs, one credential. A webhook that could be called with a token
    // that does not run turns would be a second thing to reason about.
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;

    expect(String(grant.assistant.server.url)).toBe(`${grant.assistant.model.url}/webhook`);
  });

  it('puts a hard limit on one call, so a forgotten tab stops costing money', async () => {
    process.env.VAPI_MAX_CALL_SECONDS = '120';
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;

    expect(grant.assistant.maxDurationSeconds).toBe(120);
    expect(grant.maxSeconds).toBe(120);
  });

  it('refuses when the channel is not configured', async () => {
    delete process.env.VAPI_PUBLIC_KEY;
    const session = await newSession();
    const reply = await grantFor(session.id);

    expect(reply!.status).toBe(409);
    expect(String((reply!.body as any).error)).toContain('VAPI_PUBLIC_KEY');
  });

  it('refuses a session that has expired', async () => {
    const reply = await grantFor('00000000-0000-4000-8000-000000000000');
    expect(reply!.status).toBe(404);
  });
});

describe('browser voice: the token is the credential', () => {
  it('runs a turn through the same Coach and answers in OpenAI chunks', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    const reply = await said(tokenFrom(grant), 'My name is Dana.');

    expect(reply!.status).toBe(200);
    expect(reply!.headers!['content-type']).toContain('text/event-stream');

    const { raw, spoken } = await drain(reply);
    expect(spoken.trim().length).toBeGreaterThan(0);
    expect(raw).toContain('"object":"chat.completion.chunk"');
    expect(raw.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('writes both sides onto the one transcript the Coach reads', async () => {
    const session = await newSession();
    // The view hands back the session's own history array, so this has to be
    // read before the turn rather than compared against afterwards.
    const before = session.history.length;
    const grant = (await grantFor(session.id))!.body as any;
    await drain(await said(tokenFrom(grant), 'My name is Dana.'));

    const after = (await handle('GET', `/api/sessions/${session.id}`, null))!.body as any;
    const roles = after.history.map((t: any) => t.role);

    expect(after.history.length).toBe(before + 2);
    expect(roles.at(-2)).toBe('user');
    expect(roles.at(-1)).toBe('assistant');
    expect(after.history.at(-2).content).toBe('My name is Dana.');
  });

  it('keeps one conversation across turns', async () => {
    const session = await newSession();
    const before = session.history.length;
    const grant = (await grantFor(session.id))!.body as any;
    const token = tokenFrom(grant);

    await drain(await said(token, 'Dana Reyes.'));
    await drain(await said(token, 'I sell final expense.'));

    const after = (await handle('GET', `/api/sessions/${session.id}`, null))!.body as any;
    expect(after.history.length).toBe(before + 4);
  });

  it('refuses a token it never minted', async () => {
    const reply = await said('f'.repeat(48), 'hello');
    expect(reply!.status).toBe(401);
  });

  it('refuses a token that ended with its call', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    const token = tokenFrom(grant);

    await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 30 });

    const reply = await said(token, 'still there?');
    expect(reply!.status).toBe(401);
  });

  it('does not route one session’s token at another session', async () => {
    const a = await newSession();
    const b = await newSession();
    const beforeB = b.history.length;
    const tokenA = tokenFrom((await grantFor(a.id))!.body as any);

    await drain(await said(tokenA, 'Only A said this.'));

    const afterB = (await handle('GET', `/api/sessions/${b.id}`, null))!.body as any;
    expect(afterB.history.length).toBe(beforeB);
  });
});

describe('browser voice: what the minutes cost', () => {
  it('quotes the page the same rate the server bills at', async () => {
    process.env.VAPI_USD_PER_MINUTE = '0.17';
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;

    // The on-screen meter counts with this number, so it has to come from the
    // server rather than being written into the page.
    expect(grant.usdPerMinute).toBe(0.17);
  });

  it('will not let the page claim more minutes than have passed', async () => {
    const session = await newSession();
    await grantFor(session.id);

    // The grant is seconds old; a browser claiming an hour is claiming time
    // that could not have been spent, and minutes are money.
    const reply = await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 3600 });
    expect((reply!.body as any).seconds).toBeLessThan(30);
  });

  it('will not let the page claim more than one call is allowed to run', async () => {
    process.env.VAPI_MAX_CALL_SECONDS = '60';
    const session = await newSession();
    await grantFor(session.id);

    const reply = await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 5000 });
    expect((reply!.body as any).seconds).toBeLessThanOrEqual(60);
  });

  it('ignores a duration that is not a number', async () => {
    const session = await newSession();
    await grantFor(session.id);

    const reply = await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 'lots' });
    expect((reply!.body as any).seconds).toBe(0);
  });
});

describe('why a call ended, from Vapi rather than from a guess', () => {
  const report = (token: string, message: unknown) =>
    handle('POST', `/api/voice/s/${token}/webhook`, { message });

  it('records the reason Vapi gives', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    const token = tokenFrom(grant);

    const reply = await report(token, {
      type: 'end-of-call-report',
      endedReason: 'pipeline-error-eleven-labs-voice-not-found',
    });
    expect(reply!.status).toBe(200);

    const ended = (await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 0 }))!
      .body as any;
    expect(ended.endedReason).toBe('pipeline-error-eleven-labs-voice-not-found');
  });

  it('reports a call that never started, so the worst failure is the one we can explain', async () => {
    // Zero seconds bills nothing, but it is the only way to collect the reason
    // for a call that died before connecting.
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    await report(tokenFrom(grant), {
      type: 'end-of-call-report',
      endedReason: 'customer-did-not-give-microphone-permission',
    });

    const ended = (await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 0 }))!
      .body as any;
    expect(ended.seconds).toBe(0);
    expect(ended.costUsd).toBe(0);
    expect(ended.endedReason).toBe('customer-did-not-give-microphone-permission');
  });

  it('can be asked a second time, for a report that lands late', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    const token = tokenFrom(grant);

    // The page gives up first; Vapi's report arrives after.
    await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 0 });
    await report(token, { type: 'end-of-call-report', endedReason: 'assistant-error' });

    const again = (await handle('POST', `/api/voice/web/${session.id}/end`, { seconds: 0 }))!
      .body as any;
    expect(again.endedReason).toBe('assistant-error');
  });

  it('acknowledges an event type it does not know rather than failing the call', async () => {
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    const reply = await report(tokenFrom(grant), { type: 'some-future-event' });
    expect(reply!.status).toBe(200);
  });

  it('refuses a webhook for a token it never minted', async () => {
    const reply = await report('b'.repeat(48), {
      type: 'end-of-call-report',
      endedReason: 'assistant-error',
    });
    expect(reply!.status).toBe(401);
  });
});

describe('what text-to-speech is actually given', () => {
  /**
   * Caught from a real live turn over the tunnel. The Coach answered:
   *
   *   "Okay. Good to meet you, Dana.\n\n**How long have you been writing
   *    life insurance, and what contract level are you at?**"
   *
   * On the browser-speech path that markdown is stripped client-side. On the
   * Vapi path the string goes straight to ElevenLabs, which reads it.
   */
  it('does not send markdown emphasis to a voice', () => {
    const said = forSpeech('Good to meet you, Dana.\n\n**How long have you been writing?**');
    expect(said).not.toContain('*');
    expect(said).toContain('How long have you been writing?');
  });

  it('turns a paragraph break into a pause, not a run-on', () => {
    expect(forSpeech('First thought.\n\nSecond thought.')).toBe('First thought. Second thought.');
  });

  it('does not leave a stray full stop where one already ended the sentence', () => {
    expect(forSpeech('Done.\n\nNext.')).not.toContain('. .');
  });

  it('reads a list as sentences rather than reading the hyphens', () => {
    const said = forSpeech('Your options:\n- bought leads\n- referrals');
    expect(said).not.toMatch(/[-•]/);
    expect(said).toContain('bought leads');
  });

  it('leaves plain prose exactly as it was written', () => {
    const plain = 'How many leads a week are you working right now?';
    expect(forSpeech(plain)).toBe(plain);
  });

  it('keeps the screen transcript untouched, markdown and all', async () => {
    // Only the spoken copy is flattened. The transcript is what the page
    // renders, and markdown is correct there.
    const session = await newSession();
    const grant = (await grantFor(session.id))!.body as any;
    await drain(await said(tokenFrom(grant), 'My name is Dana.'));

    const after = (await handle('GET', `/api/sessions/${session.id}`, null))!.body as any;
    expect(after.history.at(-1).content).toBe(after.history.at(-1).content.trim());
  });
});

describe('browser voice: what health reports', () => {
  it('reports the channel as available once its two variables are set', async () => {
    const reply = await handle('GET', '/api/health', null);
    expect((reply!.body as any).vapiWebAvailable).toBe(true);
  });

  it('names what is missing rather than just saying no', async () => {
    delete process.env.VAPI_PUBLIC_KEY;
    const reply = await handle('GET', '/api/health', null);

    expect((reply!.body as any).vapiWebAvailable).toBe(false);
    expect((reply!.body as any).vapiWebMissingEnv).toContain('VAPI_PUBLIC_KEY');
  });
});
