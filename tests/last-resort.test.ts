import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * An error nobody planned for.
 *
 * Its own words went to whoever made the request, so an agent adding a lead
 * could read "insert contacts: violates check constraint". Those words are for
 * the log. A scheduled job is ours to read, so its answer keeps them.
 */
vi.mock('../packages/web/server/routes.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  handle: async () => {
    throw new Error('insert contacts: violates check constraint "contacts_phone_check"');
  },
}));

const { default: server } = await import('../packages/web/server/serverless.js');

async function ask(path: string) {
  let status = 0;
  let body = '';
  const res = { writeHead: (s: number) => void (status = s), end: (b: string) => void (body = b) };
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: path, headers: {}, body: {} });
  await server(req as never, res as never);
  return body.startsWith('{') ? { status, error: (JSON.parse(body) as { error: string }).error } : { status, text: body };
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (logged = vi.spyOn(console, 'error').mockImplementation(() => {})));
afterEach(() => void vi.restoreAllMocks());

describe('an error nobody planned for', () => {
  it('is put plainly to the person, and kept in the log', async () => {
    expect(await ask('/api/sessions/x/leads')).toEqual({
      status: 500,
      error: 'Something went wrong on our side. Try again in a minute.',
    });
    expect(String(logged.mock.calls[0])).toContain('contacts_phone_check');
  });

  it('is a page, not data, for somebody who opened a form or an unsubscribe link', async () => {
    for (const path of ['/u/some-token', '/f/k7x2m9qa']) {
      const { status, text } = await ask(path);
      expect(status).toBe(500);
      expect(text).toMatch(/^<!doctype html>/);
      expect(text).toContain('Something went wrong on our side. Try again in a minute.');
      expect(text).not.toContain('contacts_phone_check');
    }
  });

  it('keeps its words for a scheduled job', async () => {
    expect((await ask('/api/internal/cron/sequences')).error).toContain('contacts_phone_check');
  });
});

describe('a request the page gets no answer to', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ends, and says it may have been saved', async () => {
    const { api } = await import('../packages/web/src/api.js');
    let limit: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      limit = init.signal ?? undefined;
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    await expect(api.health()).rejects.toThrow(/took too long to answer/);
    expect(limit).toBeInstanceOf(AbortSignal);
  });
});
