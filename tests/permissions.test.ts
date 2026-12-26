import { describe, expect, it } from 'vitest';
import { can, capabilitiesOf, isRole, ROLES, wouldOrphanOrg } from '../packages/shared/src/permissions.js';
import { AGENT_TERMS_TEXT } from '../packages/shared/src/messaging.js';
import { handle } from '../packages/web/server/routes.js';

/**
 * Who may do what.
 *
 * The line this pins is not read-vs-write. It is: who can change what the
 * system does to other people. A member working their leads is ordinary use.
 * Editing the sequence that texts a thousand contacts, or the consent wording
 * a carrier will audit, is a different act — and the role table is where that
 * distinction is either kept or quietly lost.
 */

describe('the roles mean something specific', () => {
  it('lets everyone read', () => {
    for (const role of ROLES) expect(can(role, 'read')).toBe(true);
  });

  it('lets a member work leads but not rebuild the CRM', () => {
    expect(can('member', 'work_leads')).toBe(true);
    expect(can('member', 'build')).toBe(false);
  });

  it('does not let a member edit what goes out under the business name', () => {
    // Sequences and consent wording are carrier-visible. A bad edit here is a
    // rejected registration, not a bad day.
    expect(can('member', 'edit_messaging')).toBe(false);
    expect(can('admin', 'edit_messaging')).toBe(true);
  });

  it('keeps a viewer entirely out of the way', () => {
    expect(capabilitiesOf('viewer')).toEqual(['read']);
  });

  it('stops an admin from touching billing', () => {
    // An admin runs the practice. Only the owner owns the money.
    expect(can('admin', 'manage_billing')).toBe(false);
    expect(can('owner', 'manage_billing')).toBe(true);
  });

  it('recognises only the four real roles', () => {
    expect(isRole('owner')).toBe(true);
    expect(isRole('superuser')).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });
});

describe('an org cannot be left without an owner', () => {
  const members = [
    { userId: 'u1', role: 'owner' as const },
    { userId: 'u2', role: 'admin' as const },
  ];

  it('refuses to demote the last owner', () => {
    expect(wouldOrphanOrg(members, { userId: 'u1', to: 'admin' })).toBe(true);
  });

  it('refuses to remove the last owner', () => {
    expect(wouldOrphanOrg(members, { userId: 'u1', to: 'removed' })).toBe(true);
  });

  it('allows it when there is a second owner', () => {
    const two = [...members, { userId: 'u3', role: 'owner' as const }];
    expect(wouldOrphanOrg(two, { userId: 'u1', to: 'admin' })).toBe(false);
  });

  it('does not object to demoting someone who is not an owner', () => {
    expect(wouldOrphanOrg(members, { userId: 'u2', to: 'viewer' })).toBe(false);
  });
});

describe('the auth endpoints', () => {
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const reply = await handle(method, path, body ?? null, headers);
    if (!reply) throw new Error(`no route for ${method} ${path}`);
    return reply;
  };

  it('reports honestly that auth is not configured rather than pretending', async () => {
    // This suite has no SUPABASE_SERVICE_ROLE_KEY, which is the real state of
    // the project until the key is supplied.
    const health = (await call('GET', '/api/health')).body as any;
    expect(health.authAvailable).toBe(false);
    expect(health.authMissingEnv).toContain('SUPABASE_SERVICE_ROLE_KEY');
  });

  it('refuses signup when it cannot actually create an account', async () => {
    const res = await call('POST', '/api/auth/signup', {
      email: 'jane@example.com',
      password: 'correct-horse',
      businessName: 'Jane Doe Insurance',
      agreed: true,
    });
    expect(res.status).toBe(400);
    expect((res.body as any).error).toMatch(/not configured/i);
  });

  it('creates no account without the terms box, however the request was made', async () => {
    for (const agreed of [undefined, false, 'true', 1]) {
      const res = await call('POST', '/api/auth/signup', {
        email: 'jane@example.com',
        password: 'correct-horse',
        businessName: 'Jane Doe Insurance',
        agreed,
      });
      expect(res.status).toBe(400);
      expect((res.body as any).error).toMatch(/agree to the terms/i);
    }
  });

  it('shows the same terms it records', async () => {
    const health = (await call('GET', '/api/health')).body as any;
    expect(health.terms.text).toBe(AGENT_TERMS_TEXT);
    expect(health.terms.termsUrl).toMatch(/^https:/);
  });

  it('answers 401 for an unauthenticated me', async () => {
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
  });

  it('does not say whether an email exists', async () => {
    const res = await call('POST', '/api/auth/signin', {
      email: 'nobody@example.com',
      password: 'wrong',
    });
    // Same message either way — the difference would enumerate accounts.
    expect((res.body as any).error).not.toMatch(/no such|not found|unknown user/i);
  });

  it('rejects a short password before reaching the database', async () => {
    const res = await call('POST', '/api/auth/signup', {
      email: 'jane@example.com',
      password: 'short',
      businessName: 'X',
    });
    expect(res.status).toBe(400);
    // The message is about the password, not about server configuration.
    expect((res.body as any).error).toMatch(/8 characters/i);
  });
});
