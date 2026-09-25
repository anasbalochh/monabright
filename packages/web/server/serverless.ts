import type { IncomingMessage, ServerResponse } from 'node:http';
import { handle } from './routes.js';

/**
 * The whole server, as one serverless function.
 *
 * Everything this product serves already goes through a single `handle()` —
 * one method, one path, one body, one headers object — so hosting it is a
 * matter of translating a request into that call and its reply back out.
 * Splitting the routes into a file each would mean four dozen cold starts and
 * four dozen places for the auth check to drift.
 *
 * Local development does not use this. `packages/web/server/index.ts` runs the
 * same `handle()` behind a Node http server with Vite in middleware mode, so
 * what runs here is the code that was tested there, not a second copy of it.
 *
 * The environment variables this needs are the ones the server has always
 * needed — ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 * INTERNAL_SECRET, PUBLIC_BASE_URL — plus CRON_SECRET, which the platform
 * attaches to its own scheduled calls.
 */

export const config = {
  // Node, not Edge. The Supabase and Anthropic SDKs both want Node APIs, and
  // the send path reads streams.
  runtime: 'nodejs',
};

export default async function vercel(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://vercel.local');

  /**
   * Which path was actually asked for.
   *
   * Every route reaches this function through a rewrite in vercel.json, which
   * carries the original path in `__path`. That is not decoration. The
   * catch-all filename routes one segment after /api/ and no more on this
   * platform — /api/health answered and /api/sessions/<id>/turn returned the
   * platform's own 404, never reaching this file at all — so the rewrite is
   * what makes the deeper routes exist, and it necessarily replaces the path
   * with its own.
   *
   * The pathname is the fallback, for the local Node server and for anything
   * that arrives without a rewrite. `/api/f/<key>` appears there because an
   * older rewrite sent the public form that way; the form lives at /f/<key>,
   * which is the address a lead types and a carrier opens the policy from.
   */
  const rewritten = url.searchParams.get('__path');
  const path = rewritten
    ? rewritten
    : url.pathname.startsWith('/api/f/')
      ? url.pathname.slice('/api'.length)
      : url.pathname;

  let body: unknown = null;
  if (req.method === 'POST') {
    // The platform parses JSON bodies itself, but not always — a request with
    // no content-type arrives unparsed. Both are handled rather than assumed.
    if (req.body !== undefined && req.body !== null && typeof req.body !== 'string') {
      body = req.body;
    } else {
      const raw = typeof req.body === 'string' ? req.body : await readBody(req);
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        // The one-click unsubscribe an inbox provider makes is form-encoded,
        // and it must still land. Nothing else takes a non-JSON body.
        if (!path.startsWith('/u/')) {
          send(res, 400, { error: 'Body must be JSON' });
          return;
        }
        body = {};
      }
    }
  }

  try {
    const reply = await handle(
      req.method ?? 'GET',
      path,
      body,
      req.headers as unknown as Record<string, unknown>,
    );

    if (!reply) {
      send(res, 404, { error: `No route for ${req.method} ${path}` });
      return;
    }

    if (reply.stream) {
      /**
       * The voice channel streams. Written through rather than buffered,
       * because a completion that arrives all at once is a pause the caller
       * hears.
       *
       * It hands us a writer rather than being an async iterable, which is
       * worth knowing: the first version of this file iterated it, which
       * typechecks as nothing and fails on the one endpoint nobody tests by
       * hand. Found by putting api/ into the root tsconfig, not by reading.
       */
      res.writeHead(reply.status, { ...(reply.headers ?? {}) });
      try {
        await reply.stream((chunk) => {
          if (!res.writableEnded) res.write(chunk);
        });
      } finally {
        res.end();
      }
      return;
    }

    if (reply.text !== undefined) {
      res.writeHead(reply.status, { 'content-type': 'text/html; charset=utf-8', ...(reply.headers ?? {}) });
      res.end(reply.text);
      return;
    }

    send(res, reply.status, reply.body);
  } catch (err) {
    /**
     * The message is kept, not swallowed.
     *
     * A missing key or an unreachable database surfaces here, and these
     * responses are read by whoever is deploying rather than by a customer.
     * "Something went wrong" costs an afternoon; "Missing required env var:
     * SUPABASE_URL" costs a minute.
     */
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${req.method} ${path} failed:`, message);
    send(res, 500, { error: message });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body ?? {}));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      // A body this large is not one of ours. Refused rather than buffered,
      // so a bad request cannot exhaust the function's memory.
      if (data.length > 1_000_000) reject(new Error('Body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
