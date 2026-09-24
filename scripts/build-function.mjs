/**
 * Builds the serverless function into one file.
 *
 * The platform does not bundle. It transpiles each file it traces and copies
 * them, and decides how to load each one from the nearest package.json — which
 * is fine for ordinary dependencies and cannot work here, because every
 * workspace package in this repo exports raw TypeScript:
 *
 *   "main": "./src/index.ts"
 *
 * That is deliberate and it is what makes `npm run web` a single command with
 * no build step. It also means a traced function ends up importing
 * @monabright/shared/src/index.ts at runtime, and Node cannot load a .ts:
 *
 *   ERR_MODULE_NOT_FOUND: Cannot find module .../@monabright/shared/src/index.ts
 *
 * So the function is bundled here instead, into api/, where the platform finds
 * one self-contained ES module with no bare imports left to resolve. Nothing
 * about the source changes: the same handle() runs locally behind the Node
 * server and in production behind this.
 *
 * The output is the catch-all name the platform expects, so one function
 * answers every route rather than there being forty cold starts and forty
 * places for an auth check to drift.
 */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('api', { recursive: true });

const result = await build({
  entryPoints: ['packages/web/server/serverless.ts'],
  outfile: 'api/[...path].js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // Kept: a crash in production is read as a stack trace, and minified names
  // in one would cost more than the megabyte saves.
  minify: false,
  logLevel: 'info',
  metafile: true,
});

const bytes = Object.values(result.metafile.outputs).reduce((total, o) => total + o.bytes, 0);
console.log(`\n  api/[...path].js — ${(bytes / 1024 / 1024).toFixed(1)} MB\n`);
