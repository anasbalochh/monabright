import { afterEach, describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';
import { forgetSpeech } from '../packages/web/server/tts.js';
import { forSpeech, remoteChunks, speechPieces } from '../packages/web/src/speech-text.js';

/**
 * Sage's natural voice (ElevenLabs). The key stays on the server; the page
 * asks for audio of Sage's own words in a real conversation, and falls back
 * to the browser voice when it is not set up.
 */
const key = process.env.ELEVENLABS_API_KEY;
afterEach(() => {
  forgetSpeech();
  if (key === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = key;
});

describe('the natural voice is offered only when it is set up', () => {
  it('health says so', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    expect((await handle('GET', '/api/health', null))!.body).toMatchObject({ ttsAvailable: false });
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    expect((await handle('GET', '/api/health', null))!.body).toMatchObject({ ttsAvailable: true });
  });

  it('without a key, asking for speech is refused and nothing is called', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const started = await handle('POST', '/api/sessions', {});
    const id = (started!.body as { id: string }).id;
    const reply = await handle('POST', `/api/sessions/${id}/speak`, { text: 'Hello there.' });
    expect(reply!.status).toBe(409);
  });

  it('only for a conversation that exists', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const reply = await handle('POST', '/api/sessions/00000000-0000-4000-8000-000000000000/speak', { text: 'Hi.' });
    expect(reply!.status).toBe(404);
  });
});

/**
 * ElevenLabs answers in turn from this list; what each call asked for is kept.
 * An Error in the list is a dropped connection.
 */
function elevenLabs(answers: (number | Error)[]) {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next instanceof Error) throw next;
    return next === 200
      ? new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      : new Response('no', { status: next });
  }) as typeof fetch;
  return { urls, restore: () => (globalThis.fetch = real) };
}
const JESSICA = 'cgSgspJ2msm6clMCkdW9';
const SARAH = 'EXAVITQu4vr4xnSDxMaL';

async function conversation(): Promise<string> {
  const started = await handle('POST', '/api/sessions', {});
  return (started!.body as { id: string }).id;
}

describe('a line said before is not paid for again', () => {
  it('the second time comes from the cache, with no call to ElevenLabs', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const api = elevenLabs([200]);
    try {
      const id = await conversation();
      api.urls.length = 0;
      const first = await handle('POST', `/api/sessions/${id}/speak`, { text: 'Cached hello there.' });
      expect(Array.from(first!.bytes!)).toEqual([1, 2, 3]);
      const again = await handle('POST', `/api/sessions/${id}/speak`, { text: 'Cached hello there.' });
      expect(Array.from(again!.bytes!)).toEqual([1, 2, 3]);
      expect(api.urls).toHaveLength(1);
    } finally {
      api.restore();
    }
  });
});

describe('nothing on our side gives up on her voice or changes it', () => {
  it('busy, an ElevenLabs error and a dropped connection are tried again, in the same voice', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const api = elevenLabs([200]);
    const id = await conversation();
    api.restore();
    const flaky = elevenLabs([429, 500, new TypeError('fetch failed'), 200]);
    try {
      const reply = await handle('POST', `/api/sessions/${id}/speak`, { text: 'Let us try that again.' });
      expect(reply!.status).toBe(200);
      expect(flaky.urls).toHaveLength(4);
      expect(flaky.urls.every((u) => u.includes(JESSICA))).toBe(true);
    } finally {
      flaky.restore();
    }
  });

  it('only a voice the account cannot use moves to the next voice', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const api = elevenLabs([200]);
    const id = await conversation();
    api.restore();
    const missing = elevenLabs([404, 200]);
    try {
      const reply = await handle('POST', `/api/sessions/${id}/speak`, { text: 'A voice we do not have.' });
      expect(reply!.status).toBe(200);
      expect(missing.urls[0]).toContain(JESSICA);
      expect(missing.urls[1]).toContain(SARAH);
    } finally {
      missing.restore();
    }
  });

  it('a key problem stops at once: no retry fixes it', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const api = elevenLabs([200]);
    const id = await conversation();
    api.restore();
    const refused = elevenLabs([401]);
    try {
      const reply = await handle('POST', `/api/sessions/${id}/speak`, { text: 'Wrong key.' });
      expect(reply!.status).toBe(503);
      expect(refused.urls).toHaveLength(1);
    } finally {
      refused.restore();
    }
  });

  it('the reply arrives with its first words already as audio, so she starts at once', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array([7, 8, 9]), { status: 200 })) as unknown as typeof fetch;
    try {
      const started = await handle('POST', '/api/sessions', {});
      const body = started!.body as { history: { content: string }[]; voice?: { text: string; audio: string } };
      const greeting = body.history[body.history.length - 1]!.content;
      expect(body.voice?.text).toBe(remoteChunks(speechPieces(forSpeech(greeting)))[0]);
      expect(Buffer.from(body.voice!.audio, 'base64')).toEqual(Buffer.from([7, 8, 9]));
    } finally {
      globalThis.fetch = real;
    }
  });

  it('when the voice cannot be had, the reply still comes, without it', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response('down', { status: 500 })) as unknown as typeof fetch;
    try {
      const started = await handle('POST', '/api/sessions', {});
      expect(started!.status).toBe(200);
      expect((started!.body as { voice?: unknown }).voice).toBeUndefined();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a reply is asked for in a few chunks', () => {
  it('the first sentence alone, so she starts quickly; then a few sentences a request', () => {
    const chunks = remoteChunks(['That makes sense.', 'Here is an idea.', 'It runs on its own.', 'Does that help?']);
    expect(chunks[0]).toBe('That makes sense.');
    expect(chunks).toHaveLength(2);
    expect(chunks[1]).toBe('Here is an idea. It runs on its own. Does that help?');
  });
});

describe('a reply sounds like one voice speaking, not lines put end to end', () => {
  it('each line is made knowing the lines either side, at full quality', async () => {
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    const real = globalThis.fetch;
    const asked: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      asked.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(new Uint8Array([1]), { status: 200 });
    }) as typeof fetch;
    try {
      const id = await conversation();
      asked.length = 0;
      await handle('POST', `/api/sessions/${id}/speak`, {
        text: 'Here is the middle line.',
        previous: 'This came first.',
        next: 'And this comes after.',
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]!.url).toContain('output_format=mp3_44100_128');
      expect(asked[0]!.body).toMatchObject({
        text: 'Here is the middle line.',
        previous_text: 'This came first.',
        next_text: 'And this comes after.',
      });

      // No neighbours, nothing extra sent.
      asked.length = 0;
      await handle('POST', `/api/sessions/${id}/speak`, { text: 'A line on its own.' });
      expect(asked[0]!.body).not.toHaveProperty('previous_text');
      expect(asked[0]!.body).not.toHaveProperty('next_text');
    } finally {
      globalThis.fetch = real;
    }
  });
});
