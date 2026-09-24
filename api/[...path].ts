/**
 * The function, as the platform expects to find it.
 *
 * Three lines, and each of them is the answer to a failed deployment.
 *
 * It is a committed file rather than build output because the `functions`
 * patterns in vercel.json are validated against the SOURCE tree, before the
 * build command runs:
 *
 *   Error: The pattern "api/**\/*.js" defined in `functions` doesn't match
 *   any Serverless Functions inside the `api` directory.
 *
 * It re-exports a bundle rather than importing the server directly because
 * the platform transpiles each traced file and copies it, and every workspace
 * package here exports raw TypeScript — so a traced function ends up importing
 * @monabright/shared/src/index.ts at runtime, which Node cannot load. The
 * bundle is built by scripts/build-function.mjs during the build, which is
 * finished by the time this file's import is traced.
 *
 * And the catch-all name means one function answers every route, rather than
 * forty cold starts and forty places for an auth check to drift.
 */
export { default } from '../packages/web/function/serverless.js';
