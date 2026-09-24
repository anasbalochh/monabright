/**
 * Will this actually build on Vercel?
 *
 * The one question a deploy answers slowly and expensively, asked here in two
 * seconds. Vercel bundles the function with esbuild, so this does the same:
 * if the whole import graph resolves and compiles, the build will not be the
 * thing that fails.
 *
 * The specific worry is the workspace packages. They export raw TypeScript —
 * `"main": "./src/index.ts"` — and their relative imports are written the way
 * Node wants them, `./routes.js` pointing at a file called `routes.ts`. Both
 * of those are fine for esbuild and neither is fine for plain Node, so
 * "it runs locally with tsx" proves nothing about the bundle.
 *
 * It writes to a temporary directory and deletes it, and it does not need any
 * environment variables: nothing here is executed, only compiled.
 *
 *   npm run verify:vercel
 */
import { build } from 'esbuild';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `monabright-vercel-${Date.now()}`);
const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
const entries = Object.keys(config.functions ?? {});

if (!entries.length) {
  console.error('\n  vercel.json declares no functions — nothing to check.\n');
  process.exit(1);
}

try {
  const result = await build({
    entryPoints: entries,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outdir: out,
    // Everything resolves or this fails, which is the point. Node builtins
    // are provided by the runtime; nothing else is treated as external.
    logLevel: 'silent',
    metafile: true,
  });

  const bytes = Object.values(result.metafile.outputs).reduce((total, o) => total + o.bytes, 0);
  console.log(`\n  ok — ${entries.length} function(s) bundle, ${(bytes / 1024 / 1024).toFixed(1)} MB\n`);

  /**
   * Size is worth saying out loud. Vercel's limit for a Node function is 250
   * MB unzipped, and this bundles three SDKs — so a number creeping towards it
   * is something to know before a deploy refuses.
   */
  if (bytes > 200 * 1024 * 1024) {
    console.error('  and that is close to the 250 MB function limit.\n');
    process.exit(1);
  }
} catch (err) {
  console.error('\n  This would fail on Vercel:\n');
  for (const e of err.errors ?? [{ text: String(err) }]) {
    console.error(`    ${e.text}`);
    if (e.location) console.error(`      ${e.location.file}:${e.location.line}`);
  }
  console.error('');
  process.exit(1);
} finally {
  rmSync(out, { recursive: true, force: true });
}
