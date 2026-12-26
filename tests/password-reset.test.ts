import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A forgotten password: the email with a one-time link, then the new password.
 *
 * Supabase is replaced by a stand-in, so these check what this code does with
 * its answers: the same reply whether or not the address has an account, one
 * email a minute per address, a used or expired link refused, and a new
 * password that signs the owner in.
 */

const sb = {
  generateLink: vi.fn(),
  verifyOtp: vi.fn(),
  updateUserById: vi.fn(),
  signInWithPassword: vi.fn(),
};

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      admin: { generateLink: sb.generateLink, updateUserById: sb.updateUserById },
      verifyOtp: sb.verifyOtp,
      signInWithPassword: sb.signInWithPassword,
    },
  }),
}));

vi.mock('@monabright/db', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withOrg: (_orgId: string, fn: (db: unknown) => unknown) =>
    fn({ selectOne: async () => ({ role: 'owner' }) }),
}));

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.PUBLIC_BASE_URL = 'https://sage.example.com/';

const { requestPasswordReset, resetPassword } = await import('../packages/web/server/auth.js');

let clock = 1_000_000;
const send = vi.fn(async () => {});
const deps = { send, now: () => clock };

beforeEach(() => {
  vi.clearAllMocks();
  clock += 10 * 60_000; // each test starts outside the one-a-minute window
});

describe('asking for a reset link', () => {
  it('emails a link to /reset with the token when the account exists', async () => {
    sb.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 'tok+1' } }, error: null });
    const result = await requestPasswordReset('  Owner@Example.com ', deps);
    expect(result.ok).toBe(true);
    expect(sb.generateLink).toHaveBeenCalledWith({ type: 'recovery', email: 'owner@example.com' });
    expect(send).toHaveBeenCalledWith('owner@example.com', 'https://sage.example.com/reset?token=tok%2B1');
  });

  it('answers the same, and sends nothing, when there is no such account', async () => {
    sb.generateLink.mockResolvedValue({ data: null, error: { message: 'User not found' } });
    const result = await requestPasswordReset('nobody@example.com', deps);
    expect(result).toEqual({ ok: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one email a minute to the same address', async () => {
    sb.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 't' } }, error: null });
    await requestPasswordReset('twice@example.com', deps);
    clock += 20_000;
    const again = await requestPasswordReset('twice@example.com', deps);
    expect(again.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    clock += 60_000;
    await requestPasswordReset('twice@example.com', deps);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('refuses an address that is not one, before asking Supabase', async () => {
    const result = await requestPasswordReset('not-an-email', deps);
    expect(result.ok).toBe(false);
    expect(sb.generateLink).not.toHaveBeenCalled();
  });

  it('says so when the email could not be sent', async () => {
    sb.generateLink.mockResolvedValue({ data: { properties: { hashed_token: 't' } }, error: null });
    const failing = { send: vi.fn(async () => Promise.reject(new Error('down'))), now: () => clock };
    const result = await requestPasswordReset('fails@example.com', failing);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not be sent/);
  });
});

describe('choosing the new password', () => {
  it('refuses a password under 8 characters without spending the link', async () => {
    const result = await resetPassword('tok', 'short');
    expect(result.ok).toBe(false);
    expect(sb.verifyOtp).not.toHaveBeenCalled();
  });

  it('refuses a link that was used or has expired', async () => {
    sb.verifyOtp.mockResolvedValue({ data: { user: null, session: null }, error: { message: 'expired' } });
    const result = await resetPassword('old', 'a-new-password');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/expired or was already used/);
    expect(sb.updateUserById).not.toHaveBeenCalled();
  });

  it('sets the password and signs the owner in', async () => {
    sb.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'owner@example.com' } }, error: null });
    sb.updateUserById.mockResolvedValue({ error: null });
    sb.signInWithPassword.mockResolvedValue({
      data: {
        session: { access_token: 'a', refresh_token: 'r', user: { id: 'u1' } },
        user: { id: 'u1', email: 'owner@example.com', app_metadata: { org_ids: ['o1'] } },
      },
      error: null,
    });
    const result = await resetPassword('tok', 'a-new-password');
    expect(sb.verifyOtp).toHaveBeenCalledWith({ token_hash: 'tok', type: 'recovery' });
    expect(sb.updateUserById).toHaveBeenCalledWith('u1', { password: 'a-new-password' });
    expect(sb.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'a-new-password' });
    expect(result.ok).toBe(true);
    expect(result.identity?.orgId).toBe('o1');
  });
});
