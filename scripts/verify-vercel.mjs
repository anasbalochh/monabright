/**
 * Will this actually deploy, and will it run?
 *
 * Three questions, asked in two seconds instead of in a failed deployment.
 * Every one of them has been answered wrong once, in production, on a build
 * that reported success.
 *
 * 1. Does the function build?
 *
 *    It is bundled rather than traced — see scripts/build-function.mjs — so
 *    running that build IS the check. esbuild fails loudly on anything that
 *    does not resolve.
 *
 * 2. Does every pattern in `functions` match a file that exists?
 *
 *    The function is called `api/[...path].js`, the catch-all name the
 *    platform expects, and the key in vercel.json was once the same string.
 *    It looks identical and it is not: those keys are GLOBS, and in a glob
 *    `[...]` is a character class — so the pattern matched nothing, no
 *    function deployed, and every /api/ request came back 404.
 *
 * 3. Will it be loaded as the kind of module it is?
 *
 *    The platform decides that from the `type` field of the nearest
 *    package.json to the function. api/ is at the repo root, so that is the
 *    root package.json — and when it said nothing, the ES module bundle was
 *    loaded as CommonJS and every route returned 500.
 *
 * Nothing here is executed, so no environment variables are needed.
 *
 *   npm run verify:vercel
 */
import { execSync } from 'node:child_process';
import { minimatch } from 'minimatch';
import { readdirSync, readFileSync, statSync } from 'node:fs';

const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
const patterns = Object.keys(config.functions ?? {});

if (!patterns.length) {
  console.error('\n  vercel.json declares no functions — nothing to check.\n');
  process.exit(1);
}

// -------------------------------------------------------- 1. does it build
try {
  execSync('node scripts/build-function.mjs', { stdio: 'pipe' });
} catch (err) {
  console.error('\n  The function does not build, so this would fail on Vercel:\n');
  console.error(String(err.stderr ?? err.stdout ?? err).trim());
  console.error('');
  process.exit(1);
}

// ------------------------------------------------- 2. is it named correctly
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
 * minimatch; so does this, and the two agree by construction rather than by
 * my reading of a docs page.
 */
const onDisk = filesUnder('api');
const unmatched = patterns.filter((pattern) => !onDisk.some((file) => minimatch(file, pattern)));

if (unmatched.length) {
  console.error('\n  These patterns in vercel.json match no file, so no function would deploy:\n');
  for (const pattern of unmatched) console.error(`    ${pattern}`);
  console.error(`\n  What is actually under api/: ${onDisk.join(', ')}\n`);
  process.exit(1);
}

// ----------------------------------------------- 3. will it be loaded as ESM
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (pkg.type !== 'module') {
  console.error(
    '\n  The root package.json has no "type": "module", so the bundle in api/ would be\n' +
      '  loaded as CommonJS — and it is an ES module. That deploys green and returns 500\n' +
      '  on every route.\n',
  );
  process.exit(1);
}

/**
 * The size that matters is the bundle's, not the stub's.
 *
 * What sits in api/ is three lines re-exporting the build output; measuring
 * that would report 0.0 MB for ever and never notice the thing it is meant
 * to watch.
 */
const bundle = 'packages/web/function/serverless.js';
let bytes = 0;
try {
  bytes = statSync(bundle).size;
} catch {
  console.error(`\n  ${bundle} was not built, so the stub in api/ re-exports nothing.\n`);
  process.exit(1);
}

console.log(`\n  ok — ${onDisk.length} function(s), named and loadable, ${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * Size is worth saying out loud. The limit for a Node function is 250 MB
 * unzipped and this bundles three SDKs, so a number creeping towards it is
 * something to know before a deploy refuses.
 */
if (bytes > 200 * 1024 * 1024) {
  console.error('  and that is close to the 250 MB function limit.\n');
  process.exit(1);
}

/**
 * The schedule is a plan limit, and the deploy is REFUSED rather than degraded
 * — "Hobby accounts are limited to daily cron jobs" — so it is worth reading
 * here instead of in a rejected build.
 *
 * This repo keeps no `crons` block for that reason; pg_cron in the database
 * has no such limit and the endpoints are the same either way. The check stays
 * because moving the schedule back here on Pro is three lines, and three lines
 * is exactly how a Hobby deploy gets refused again.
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
