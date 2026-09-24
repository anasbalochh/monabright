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
 * api/[...path].ts re-exports the output, and that stub is what the platform
 * finds: the `functions` patterns in vercel.json are validated against the
 * source tree before the build runs, so a file this script creates is not
 * there yet to be matched.
 */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('packages/web/function', { recursive: true });

const result = await build({
  entryPoints: ['packages/web/server/serverless.ts'],
  outfile: 'packages/web/function/serverless.js',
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
console.log(`\n  packages/web/function/serverless.js — ${(bytes / 1024 / 1024).toFixed(1)} MB\n`);
