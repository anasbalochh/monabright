import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, unexpectedReply } from './routes.js';
import { liveReady } from './coach-live.js';

/**
 * One process, one port, both platforms.
 *
 * In development Vite runs as middleware inside this server, so `npm run dev`
 * is a single command with no shell operators — which matters, because the
 * team is on Windows. In production the same server hands out the built
 * client. Either way the API and the app share an origin, so there is no CORS
 * and no second URL to configure.
 */

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const repoRoot = resolve(root, '../../');
const PORT = Number(process.env.PORT ?? 5173);
const isProd = process.env.NODE_ENV === 'production';

loadEnv();

const server = createServer();

if (isProd) {
  const dist = join(root, 'dist');
  if (!existsSync(dist)) {
    console.error('No build found. Run `npm run build` in packages/web first.');
    process.exit(1);
  }
  server.on('request', async (req, res) => {
    if (await api(req, res)) return;
    await serveStatic(dist, req.url ?? '/', res);
  });
  start();
} else {
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({
    root,
    server: { middlewareMode: true },
    appType: 'spa',
  });
  server.on('request', async (req, res) => {
    if (await api(req, res)) return;
    vite.middlewares(req, res);
  });
  start();
}

function start(): void {
  server.listen(PORT, () => {
    const live = liveReady();
    console.log(`\n  Monabright Coach   http://localhost:${PORT}\n`);
    console.log(
      live.ok
        ? '  Mode: live. The Coach is the real one, and every call is recorded as an agent_runs row.'
        : `  Mode: demo. Missing ${live.missing.join(', ')}, so the conversation is scripted.\n` +
          '        Everything after the conversation — validation, the catalog, the build — is the real code.',
    );
    console.log('');
  });
}

/** Returns true when the request was an API request and has been answered. */
async function api(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  // /f/ is the public form, and its Privacy Policy and Terms hang off the same
  // key. None of them are API paths, but all of them are ours, not Vite's.
  const ours =
    url.pathname.startsWith('/api/') ||
    /^\/f\/[a-z0-9]{4,32}(\/(privacy|terms))?$/.test(url.pathname);
  if (!ours) return false;

  let body: unknown = null;
  if (req.method === 'POST') {
    const raw = await readBody(req);
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      // Twilio's webhooks are form-encoded; nothing else takes a non-JSON body.
      if (!url.pathname.startsWith('/api/twilio/')) {
        send(res, 400, { error: 'Body must be JSON' });
        return true;
      }
      body = Object.fromEntries(new URLSearchParams(raw));
    }
  }

  try {
    // Headers are passed through because the voice channel authenticates on
    // a shared secret Vapi sends with every request.
    const reply = await handle(
      req.method ?? 'GET',
      url.pathname,
      body,
      req.headers as Record<string, unknown>,
    );
    if (!reply) send(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
    else if (reply.stream) await sendStream(res, reply.status, reply.stream, reply.headers ?? {});
    else if (reply.bytes) {
      res.writeHead(reply.status, { 'content-length': reply.bytes.byteLength, ...(reply.headers ?? {}) });
      res.end(Buffer.from(reply.bytes));
    }
    else if (reply.text !== undefined) sendRaw(res, reply.status, reply.text, reply.headers ?? {});
    else send(res, reply.status, reply.body);
  } catch (err) {
    const reply = unexpectedReply(req.method, url.pathname, err);
    if (reply.text !== undefined) sendRaw(res, reply.status, reply.text, {});
    else send(res, reply.status, reply.body);
  }
  return true;
}

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) fail(new Error('Body too large'));
    });
    req.on('end', () => done(data));
    req.on('error', fail);
  });
}

function send(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

/**
 * A body we have already serialised.
 *
 * The custom-LLM contract Vapi speaks answers with server-sent events, not
 * JSON, so that one route needs to set its own content type.
 */
function sendRaw(
  res: import('node:http').ServerResponse,
  status: number,
  text: string,
  headers: Record<string, string>,
): void {
  res.writeHead(status, { 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/**
 * A body written out as it is produced.
 *
 * Browser voice needs this: the Coach takes seconds to answer, and those
 * seconds are silence in someone's headphones. Headers go out first so Vapi
 * knows the stream is alive, then the handler writes as it has something to
 * say. No content-length, because the length is not known when the first byte
 * leaves.
 *
 * A write after the socket has gone is a no-op rather than a throw — the page
 * may have hung up mid-turn, and that is a normal end to a call, not an error
 * worth failing the request over.
 */
async function sendStream(
  res: import('node:http').ServerResponse,
  status: number,
  stream: (write: (chunk: string | Uint8Array) => void) => Promise<void>,
  headers: Record<string, string>,
): Promise<void> {
  res.writeHead(status, headers);
  try {
    await stream((chunk) => {
      if (!res.writableEnded) res.write(chunk);
    });
  } finally {
    res.end();
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

async function serveStatic(dist: string, urlPath: string, res: import('node:http').ServerResponse): Promise<void> {
  const clean = urlPath.split('?')[0]!.replace(/\.\.+/g, '');
  const file = join(dist, clean === '/' ? 'index.html' : clean);
  const target = existsSync(file) && extname(file) ? file : join(dist, 'index.html');
  const data = await readFile(target);
  res.writeHead(200, { 'content-type': TYPES[extname(target)] ?? 'application/octet-stream' });
  res.end(data);
}

/**
 * Reads .env.local from the repo root.
 *
 * Deliberately minimal, and it never overwrites a variable already set in the
 * environment — so a real deployment's secrets always win over a file someone
 * left behind.
 */
function loadEnv(): void {
  for (const name of ['.env.local', '.env']) {
    const path = join(repoRoot, name);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || process.env[m[1]!]) continue;
      const value = m[2]!.trim().replace(/^["']|["']$/g, '');
      if (value) process.env[m[1]!] = value;
    }
  }
}
