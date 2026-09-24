/**
 * Will this actually deploy?
 *
 * Two questions a deploy answers slowly and expensively, asked here in two
 * seconds. Both have been answered wrong once already.
 *
 * 1. Does every pattern in `functions` match a file that exists?
 *
 *    The function is called `api/[...path].ts` — Vercel's catch-all naming —
 *    and the key in vercel.json was the same string. It looks identical and it
 *    is not: those keys are GLOBS, and in a glob `[...]` is a character class,
 *    so the pattern matched nothing. No function was deployed and every /api/
 *    request came back 404 from a build that reported no problem at all.
 *
 *    The first version of this script could not catch that, because it handed
 *    the patterns to esbuild as file paths — where `api/[...path].ts` is just
 *    a filename, and resolves. It checked the wrong thing and said ok.
 *
 * 2. Does the function bundle?
 *
 *    The workspace packages export raw TypeScript — `"main": "./src/index.ts"`
 *    — and their relative imports are written the way Node wants them,
 *    `./routes.js` pointing at a file called `routes.ts`. Both are fine for a
 *    bundler and neither is fine for plain Node, so "it runs locally with tsx"
 *    proves nothing about the build.
 *
 * Nothing here is executed, so no environment variables are needed.
 *
 *   npm run verify:vercel
 */
import { build } from 'esbuild';
import { minimatch } from 'minimatch';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
const patterns = Object.keys(config.functions ?? {});

if (!patterns.length) {
  console.error('\n  vercel.json declares no functions — nothing to check.\n');
  process.exit(1);
}

/** Every file under api/, written with forward slashes like the globs are. */
function filesUnder(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = `${dir}/${name}`;
    if (statSync(full).isDirectory()) found.push(...filesUnder(full));
    else found.push(full);
  }
  return found;
}

/**
 * Glob matching is minimatch's job, not this file's.
 *
 * Hand-rolling it is what caused the bug this check exists to catch, and then
 * the first hand-rolled version of the check got the semantics wrong in the
 * other direction and called the broken pattern fine. The platform globs with
 * minimatch; so does this, and the two agree by construction rather than by my
 * reading of a docs page.
 */
const onDisk = filesUnder('api');
const unmatched = patterns.filter((pattern) => !onDisk.some((file) => minimatch(file, pattern)));

if (unmatched.length) {
  console.error('\n  These patterns in vercel.json match no file, so no function would deploy:\n');
  for (const pattern of unmatched) console.error(`    ${pattern}`);
  console.error(`\n  What is actually under api/: ${onDisk.join(', ')}\n`);
  process.exit(1);
}

/**
 * Will the function be compiled as the same kind of module as what it imports?
 *
 * This one shipped and took the whole app down with it. The platform does not
 * bundle a function the way the check below does — it transpiles each file and
 * copies them, and decides CommonJS or ES module from the `type` field of the
 * nearest package.json to the FUNCTION. The function lives in api/ at the repo
 * root, so that is the root package.json, which said nothing and therefore
 * meant CommonJS. Every workspace package it imports says "type": "module".
 *
 *   ERR_REQUIRE_ESM: require() of ES Module .../routes.js
 *   from /var/task/api/[...path].js not supported
 *
 * Every route, 500, on a build that reported success. The bundle check could
 * not see it: bundling resolves the difference away, which is exactly why it
 * is not the thing the platform does.
 */
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (pkg.type !== 'module') {
  console.error(
    '\n  The root package.json has no "type": "module", so the function would be built as\n' +
      '  CommonJS — and every workspace package it imports is an ES module. That deploys\n' +
      '  green and returns 500 on every route with ERR_REQUIRE_ESM.\n',
  );
  process.exit(1);
}

const out = join(tmpdir(), `monabright-vercel-${Date.now()}`);

try {
  const result = await build({
    // The files, not the patterns. esbuild does not expand globs, and handing
    // it one is how the check above came to be missing in the first place.
    entryPoints: onDisk,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outdir: out,
    // Everything resolves or this fails, which is the point. Node builtins are
    // provided by the runtime; nothing else is treated as external.
    logLevel: 'silent',
    metafile: true,
  });

  const bytes = Object.values(result.metafile.outputs).reduce((total, o) => total + o.bytes, 0);
  console.log(
    `\n  ok — ${onDisk.length} function(s), matched and bundling, ${(bytes / 1024 / 1024).toFixed(1)} MB`,
  );

  /**
   * The schedule is a plan limit, and the deploy is REFUSED rather than
   * degraded — "Hobby accounts are limited to daily cron jobs" — so it is
   * worth reading here instead of in a rejected build.
   *
   * This repo keeps no `crons` block for that reason; pg_cron in the database
   * has no such limit and the endpoints are the same either way. The check
   * stays because moving the schedule back here on Pro is three lines, and
   * three lines is exactly how a Hobby deploy gets refused again.
   */
  const crons = config.crons ?? [];
  const oftener = crons.filter((c) => !/^\d+ \d+ \* \* \*$/.test(String(c.schedule)));
  if (crons.length > 2 || oftener.length) {
    console.log(
      `  ${crons.length} cron job(s), ${oftener.length} more often than daily — needs Pro.\n` +
        '  On Hobby the deploy is refused outright: two jobs, once a day each.\n',
    );
  } else if (!crons.length) {
    console.log('  no crons here — the schedule is in supabase/schedule.sql\n');
  } else {
    console.log('');
  }

  /**
   * Size is worth saying out loud. The limit for a Node function is 250 MB
   * unzipped and this bundles three SDKs, so a number creeping towards it is
   * something to know before a deploy refuses.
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
