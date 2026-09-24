/**
 * Run the deployed artifact, here.
 *
 * verify:vercel proves the function bundles. Bundling is not running: a
 * CommonJS dependency pulled into an ES module bundle can compile perfectly
 * and then throw "Dynamic require of ... is not supported" on the first
 * request — which reaches a browser as a 500 with nothing else to go on.
 *
 * So this bundles it the way the platform does and serves it behind a real
 * http server, so the failure happens here where the message is readable.
 */
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.argv[2] ?? '.';
const port = Number(process.env.PORT ?? 5199);

// The same env the deployment would hold.
for (const name of ['.env.local', '.env']) {
  const file = join(root, name);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]]) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, '');
    if (value) process.env[m[1]] = value;
  }
}

const out = resolve(root, 'node_modules', '.cache-vercel-fn.mjs');

await build({
  entryPoints: [join(root, 'packages/web/server/serverless.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: out,
  logLevel: 'silent',
});

const mod = await import(`file://${out.replace(/\\/g, '/')}`);
const fn = mod.default;

const server = createServer((req, res) => {
  fn(req, res).catch((err) => {
    console.error('THREW:', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err?.message ?? err) }));
  });
});

server.listen(port, () => console.log(`\n  the deployed artifact is serving on http://localhost:${port}\n`));
