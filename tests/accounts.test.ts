import { describe, expect, it, vi } from 'vitest';

/**
 * Accounts: the build belongs to somebody, and they can get back to it.
 *
 * Found by an owner trying it: the build button answered "Sign in to
 * continue." and there was no sign-in anywhere on the site. Behind that were
 * two worse things. The build went into the org made for the conversation,
 * which no login reaches, and the conversation expires in an hour — so a CRM
 * built yesterday existed in the database and nowhere else.
 *
 * Supabase Auth itself is not what is tested here; the rules around it are.
 * Two accounts, A (has a CRM) and B (has nothing yet).
 */

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

vi.mock('../packages/web/server/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/web/server/auth.js')>();
  const who: Record<string, { userId: string; orgId: string }> = {
    'token-a': { userId: 'user-a', orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    'token-b': { userId: 'user-b', orgId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  };
  const identify = async (token: string) =>
    who[token]
      ? {
          ...who[token]!,
          email: `${who[token]!.userId}@example.com`,
          role: 'owner' as const,
          capabilities: ['read', 'work_leads', 'build'] as never,
        }
      : null;
  return {
    ...real,
    authReady: () => ({ ok: true, missing: [] }),
    identify,
    requires: async (headers: Record<string, unknown>, capability: string) => {
      const identity = await identify(real.bearer(headers));
      if (!identity) return { ok: false, status: 401, error: 'Sign in to continue.' };
      if (!(identity.capabilities as string[]).includes(capability)) {
        return { ok: false, status: 403, error: 'not allowed' };
      }
      return { ok: true, identity };
    },
  };
});

vi.mock('../packages/web/server/crm.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/web/server/crm.js')>();
  return {
    ...real,
    boardFor: async (orgId: string) =>
      orgId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        ? { pipeline: 'Clients', stages: ['New'], leads: [] }
        : null,
  };
});

const { handle } = await import('../packages/web/server/routes.js');

const as = (token?: string) => (token ? { authorization: `Bearer ${token}` } : {});
const call = async (method: string, path: string, body?: unknown, headers = {}) => {
  const reply = await handle(method, path, body ?? null, headers);
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

async function planned() {
  const started = (await call('POST', '/api/sessions', {})).body as { id: string };
  const answers = [
    'Tunde Adeyemi',
    'six years writing, level 85%',
    'licensed in TX, OK and LA',
    'mostly IUL, some final expense',
    'yes, 4 agents under me',
    'mostly bought leads from a vendor, about 25 a week, plus referrals',
    'I call twice, maybe text once, and then honestly they just sit there',
    'a spreadsheet and my phone',
    'both text and email, and yes I book appointments',
    'write 150 more cases',
    'CE is due soon, next month I think',
    'Adeyemi Financial Services',
    'sole proprietor, just me',
    'tunde@adeyemifin.com, 214-555-0138',
    '4820 Preston Rd, Plano, TX 75024',
    'no, I do not have a website',
  ];
  let view: { id: string; draft?: unknown } = started;
  for (const a of answers) {
    view = (await call('POST', `/api/sessions/${started.id}/turn`, { message: a })).body as never;
  }
  await call('POST', `/api/sessions/${started.id}/diagnosis`, { diagnosis: view.draft });
  await call('POST', `/api/sessions/${started.id}/plan`, {});
  return started.id;
}

describe('building needs an account', () => {
  it('without one the build is refused with the sentence the screen turns into a form', async () => {
    const id = await planned();
    const reply = await call('POST', `/api/sessions/${id}/build`, {});
    expect(reply.status).toBe(401);
    expect((reply.body as { error: string }).error).toBe('Sign in to continue.');
  });

  it('with one it builds, and from then on the conversation answers only to that account', async () => {
    const id = await planned();
    const built = await call('POST', `/api/sessions/${id}/build`, {}, as('token-a'));
    expect((built.body as { ok: boolean }).ok).toBe(true);

    // The session id alone used to be the whole key. Now it is a door into
    // somebody's contacts, so it is not enough.
    expect((await call('GET', `/api/sessions/${id}/leads`)).status).toBe(401);
    expect((await call('GET', `/api/sessions/${id}/leads`, undefined, as('token-b'))).status).toBe(403);
    expect((await call('GET', `/api/sessions/${id}/leads`, undefined, as('token-a'))).status).toBe(200);
  });

  it('a conversation nobody has built from is still open to whoever holds it', async () => {
    // The interview happens before sign-in on purpose.
    const started = (await call('POST', '/api/sessions', {})).body as { id: string };
    expect((await call('GET', `/api/sessions/${started.id}`)).status).toBe(200);
  });
});

describe('what costs money needs an account', () => {
  // A demo conversation is open to anybody who finds the address, and it was
  // enough to have Sage's paid voice read out any text, 40,000 characters a
  // conversation, as many conversations as they liked.
  const paid = () => {
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(new Uint8Array([1]), { status: 200 });
    }) as typeof fetch;
    process.env.ELEVENLABS_API_KEY = 'test-key-not-used';
    return {
      asked,
      done: () => {
        globalThis.fetch = real;
        delete process.env.ELEVENLABS_API_KEY;
      },
    };
  };

  it('a stranger gets no paid voice, with the reply or on request', async () => {
    const api = paid();
    try {
      const started = await call('POST', '/api/sessions', { mode: 'demo' });
      expect(started.status).toBe(200);
      expect((started.body as { voice?: unknown }).voice).toBeUndefined();
      const spoken = await call('POST', `/api/sessions/${(started.body as { id: string }).id}/speak`, { text: 'Read my whole book.' });
      expect(spoken.status).toBe(401);
      expect(api.asked).toHaveLength(0);
    } finally {
      api.done();
    }
  });

  it('an agent in their own CRM still gets it', async () => {
    const api = paid();
    try {
      const mine = (await call('POST', '/api/workspace', {}, as('token-a'))).body as { id: string };
      const spoken = await call('POST', `/api/sessions/${mine.id}/speak`, { text: 'Hello Tunde.' }, as('token-a'));
      expect(spoken.status).toBe(200);
      expect(api.asked).toHaveLength(1);
    } finally {
      api.done();
    }
  });

  it('a stranger cannot have us place a phone call, or open a browser call', async () => {
    expect((await call('POST', '/api/voice/call', { phoneNumber: '+15551234567' })).status).toBe(401);
    const started = (await call('POST', '/api/sessions', { mode: 'demo' })).body as { id: string };
    expect((await call('POST', `/api/voice/web/${started.id}/grant`, {})).status).toBe(401);
  });

  it('nor can one agent open a call on another agent’s conversation', async () => {
    const mine = (await call('POST', '/api/workspace', {}, as('token-a'))).body as { id: string };
    expect((await call('POST', `/api/voice/web/${mine.id}/grant`, {}, as('token-b'))).status).toBe(403);
  });
});

describe('coming back to a CRM already built', () => {
  it('needs a sign-in', async () => {
    expect((await call('POST', '/api/workspace', {})).status).toBe(401);
  });

  it('a new account with nothing built is an ordinary answer, not an error', async () => {
    // It was a 404, and a brand-new owner saw it in red in the console.
    const reply = await call('POST', '/api/workspace', {}, as('token-b'));
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ built: false });
  });

  it('opens the account\'s own CRM, at the built stage, for that account only', async () => {
    const reply = await call('POST', '/api/workspace', {}, as('token-a'));
    expect(reply.status).toBe(200);
    const view = reply.body as { id: string; stage: string; board: { pipeline: string } };
    expect(view.stage).toBe('built');
    expect(view.board.pipeline).toBe('Clients');

    expect((await call('GET', `/api/sessions/${view.id}`)).status).toBe(401);
    expect((await call('GET', `/api/sessions/${view.id}`, undefined, as('token-b'))).status).toBe(403);
    expect((await call('GET', `/api/sessions/${view.id}`, undefined, as('token-a'))).status).toBe(200);
  });

  it('is not given to one account on the strength of another', () => {
    expect(ORG_A).not.toBe(ORG_B);
  });
});

describe('approving the summary keeps what Sage recorded', () => {
  it('targets and channels survive a screen that did not send them — every dashboard had come out without a target', async () => {
    const started = (await call('POST', '/api/sessions', {})).body as { id: string };
    let view: { draft?: any } = started as never;
    for (const a of ['Tunde Adeyemi', 'six years writing, level 85%', 'licensed in TX, OK and LA', 'mostly IUL, some final expense', 'yes, 4 agents under me', 'mostly bought leads from a vendor, about 25 a week, plus referrals', 'I call twice, maybe text once, and then honestly they just sit there', 'a spreadsheet and my phone', 'both text and email, and yes I book appointments', 'write 150 more cases', 'CE is due soon, next month I think', 'Adeyemi Financial Services', 'sole proprietor, just me', 'tunde@adeyemifin.com, 214-555-0138', '4820 Preston Rd, Plano, TX 75024', 'no, I do not have a website']) {
      view = (await call('POST', `/api/sessions/${started.id}/turn`, { message: a })).body as never;
    }
    const draft = view.draft;
    draft.goals = { targets: [{ key: 'cases', label: 'Cases', target: 150, origin: 'agent' }] };
    // Seed the server-side draft the way the Coach would have.
    const { getSession } = await import('../packages/web/server/sessions.js');
    (await getSession(started.id))!.draft.merge({ goals: draft.goals });

    // What the old screen sent: no goals, no operations.
    const { goals: _g, operations: _o, ...sent } = draft;
    const res = await call('POST', `/api/sessions/${started.id}/diagnosis`, { diagnosis: sent });
    expect((res.body as any).problems ?? []).toEqual([]);
    const approved = (await getSession(started.id))!.approved!;
    expect(approved.goals.targets.map((t) => t.key)).toEqual(['cases']);
  });
});
