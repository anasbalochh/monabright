import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The website check: what a carrier would find, found first.
 *
 * It fetches an address somebody typed, from inside our server, so half of
 * this is about where it must never go.
 */

const names: Record<string, string> = {};
vi.mock('node:dns', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns')>();
  return {
    ...real,
    lookup: (host: string, _options: unknown, done: (e: Error | null, a?: unknown) => void) => {
      const address = names[host];
      if (address) done(null, [{ address, family: address.includes(':') ? 6 : 4 }]);
      else done(Object.assign(new Error('no such host'), { code: 'ENOTFOUND' }));
    },
  };
});

const { isPrivateAddress, websiteProblem } = await import('../packages/web/server/website.js');

const answers = (...replies: { status: number; location?: string }[]) => {
  const opened: string[] = [];
  const open = async (url: URL) => {
    opened.push(url.href);
    return replies[Math.min(opened.length, replies.length) - 1]!;
  };
  return { open, opened };
};
const fails = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};

describe('what the agent is told about their website', () => {
  const site = 'https://sararivera.com';

  it('nothing, when it opens, directly or after a redirect', async () => {
    expect(await websiteProblem(site, answers({ status: 200 }).open)).toBeNull();
    const moved = answers({ status: 301, location: 'https://www.sararivera.com/home' }, { status: 200 });
    expect(await websiteProblem(site, moved.open)).toBeNull();
    expect(moved.opened[1]).toBe('https://www.sararivera.com/home');
  });

  it('nothing, when it is there and turns robots away', async () => {
    for (const status of [401, 403, 405, 429]) {
      expect(await websiteProblem(site, answers({ status }).open)).toBeNull();
    }
  });

  it('what is wrong, when it does not open', async () => {
    const says = async (open: Parameters<typeof websiteProblem>[1]) => {
      const problem = await websiteProblem(site, open);
      expect(problem?.sure).toBe(true);
      return problem!.says;
    };
    expect(await says(answers({ status: 404 }).open)).toMatch(/page not found/);
    expect(await says(answers({ status: 503 }).open)).toMatch(/503/);
    expect(await says(answers({ status: 302, location: '/' }).open)).toMatch(/never opens/);
    expect(await says(fails('ENOTFOUND'))).toMatch(/no website at sararivera\.com/);
    expect(await says(fails('ECONNREFUSED'))).toMatch(/does not answer/);
    expect(await says(fails('CERT_HAS_EXPIRED'))).toMatch(/security warning/);
  });

  it('is not sure when there is no answer at all, which may only be us', async () => {
    expect(await websiteProblem(site, fails('ABORT_ERR'))).toMatchObject({ sure: false });
    expect(await websiteProblem(site, fails('ECONNRESET'))).toMatchObject({ sure: false });
  });
});

describe('where it never goes', () => {
  let inside: Server;
  let port: number;
  let visits = 0;
  beforeAll(async () => {
    inside = createServer((_req, res) => {
      visits++;
      res.end('private');
    });
    await new Promise<void>((ready) => inside.listen(0, '127.0.0.1', ready));
    port = (inside.address() as AddressInfo).port;
  });
  afterAll(() => {
    inside.close();
  });

  it('a public name that leads to our own network', async () => {
    for (const address of ['127.0.0.1', '::ffff:127.0.0.1']) {
      names['inside.example.com'] = address;
      expect(await websiteProblem(`http://inside.example.com:${port}`)).toMatchObject({ sure: true });
    }
    expect(visits).toBe(0);
  });

  it('a public website that redirects there', async () => {
    for (const location of [`http://127.0.0.1:${port}/`, 'http://localhost/', 'http://[::1]/', 'file:///etc/passwd']) {
      const site = answers({ status: 302, location }, { status: 200 });
      expect(await websiteProblem('https://sararivera.com', site.open)).toMatchObject({ sure: true });
      expect(site.opened).toHaveLength(1);
    }
  });

  it('knows a private address when it sees one', () => {
    for (const a of ['10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) expect(isPrivateAddress(a), a).toBe(false);
  });
});
