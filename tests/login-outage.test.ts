import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The login service not answering is not the agent being signed out.
 *
 * Both used to look the same. A moment without Supabase told an agent with
 * the right password that it did not match, and, when it fell on the hourly
 * renewal of a login, signed them out of their CRM in the middle of their work.
 */

const sb = {
  getUser: vi.fn(),
  refreshSession: vi.fn(),
  signInWithPassword: vi.fn(),
  generateLink: vi.fn(),
  verifyOtp: vi.fn(),
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      admin: { generateLink: sb.generateLink },
      getUser: sb.getUser,
      refreshSession: sb.refreshSession,
      signInWithPassword: sb.signInWithPassword,
      verifyOtp: sb.verifyOtp,
    },
  }),
}));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';

const stored = new Map<string, string>([
  ['monabright.auth', JSON.stringify({ accessToken: 'old', refreshToken: 'r1', identity: { email: 'a@example.com' } })],
]);
vi.stubGlobal('localStorage', {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
});

const { handle } = await import('../packages/web/server/routes.js');
const { requestPasswordReset } = await import('../packages/web/server/auth.js');
const { account, api } = await import('../packages/web/src/api.js');

// What Supabase's client gives when the network fails: a status of 0.
const down = { name: 'AuthRetryableFetchError', status: 0, message: 'fetch failed' };
const busy = { name: 'AuthApiError', status: 429, message: 'Request rate limit reached' };
const refused = { name: 'AuthApiError', status: 400, message: 'Invalid' };
const post = (path: string, body: unknown) => handle('POST', path, body);
const words = (reply: { body?: unknown } | null) => (reply!.body as { error: string }).error;

beforeEach(() => vi.clearAllMocks());

describe('on the server', () => {
  for (const [name, error] of [['down', down], ['over its limit', busy]] as const) {
    it(`does not call a password wrong when the login service is ${name}`, async () => {
      sb.signInWithPassword.mockResolvedValue({ data: {}, error });
      const reply = await post('/api/auth/signin', { email: 'a@example.com', password: 'right-one' });
      expect(reply!.status).toBe(503);
      expect(words(reply)).toMatch(/try again in a minute/i);
      expect(words(reply)).not.toMatch(/match/);
    });

    it(`does not call a login over when the login service is ${name}`, async () => {
      sb.refreshSession.mockResolvedValue({ data: {}, error });
      expect((await post('/api/auth/refresh', { refreshToken: 'r1' }))!.status).toBe(503);
      sb.getUser.mockResolvedValue({ data: {}, error });
      expect((await handle('GET', '/api/auth/me', null, { authorization: 'Bearer t' }))!.status).toBe(503);
    });

    it(`does not call a reset link used, or an email sent, when it is ${name}`, async () => {
      sb.verifyOtp.mockResolvedValue({ data: {}, error });
      const reply = await post('/api/auth/reset', { token: 't', password: 'long-enough' });
      expect(reply!.status).toBe(503);
      sb.generateLink.mockResolvedValue({ data: null, error });
      const send = vi.fn(async () => {});
      const asked = requestPasswordReset(`${error.status}@example.com`, { send });
      await expect(asked).rejects.toThrow();
    });
  }

  it('still refuses a wrong password and a finished login', async () => {
    sb.signInWithPassword.mockResolvedValue({ data: {}, error: refused });
    const wrong = await post('/api/auth/signin', { email: 'a@example.com', password: 'x' });
    expect([wrong!.status, words(wrong)]).toEqual([401, 'That email and password do not match.']);
    sb.refreshSession.mockResolvedValue({ data: {}, error: refused });
    expect((await post('/api/auth/refresh', { refreshToken: 'r1' }))!.status).toBe(401);
  });

  it('sends the reset email on the next try when the first one failed', async () => {
    sb.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 't' } }, error: null });
    const send = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
    expect((await requestPasswordReset('again@example.com', { send })).ok).toBe(false);
    expect((await requestPasswordReset('again@example.com', { send })).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('on the page', () => {
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  /** The server: an old token is refused, and `renewal` answers the renewal. */
  const server = (renewal: () => Response) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (path: string, init: { headers: Record<string, string> }) => {
      asked.push(path);
      if (path === '/api/auth/refresh') return renewal();
      return init.headers.authorization === 'Bearer new' ? answer(200, { profile: {} }) : answer(401, { error: 'Sign in to continue.' });
    });
    return asked;
  };

  it('keeps the agent signed in when a renewal could not be answered', async () => {
    server(() => answer(503, { error: 'Your login could not be checked just now. Try again in a minute.' }));
    await expect(api.profile()).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/could not be checked/) });
    expect(account.current()).not.toBeNull();
    expect(stored.has('monabright.auth')).toBe(true);
  });

  it('renews once for everything a screen asks at the same time', async () => {
    const asked = server(() => answer(200, { accessToken: 'new', refreshToken: 'r2', identity: { email: 'a@example.com' } }));
    await Promise.all([api.profile(), api.profile(), api.profile()]);
    expect(asked.filter((p) => p === '/api/auth/refresh')).toHaveLength(1);
  });

  it('signs out when the renewal is refused', async () => {
    vi.stubGlobal('fetch', async () => answer(401, { error: 'Sign in to continue.' }));
    const ended = vi.fn();
    account.onEnded(ended);
    // The page has to know, or it goes on showing "Sign out" and no way back in.
    await expect(api.profile()).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/login has ended.*Log in/) });
    expect(account.current()).toBeNull();
    expect(ended).toHaveBeenCalledTimes(1);
  });
});
