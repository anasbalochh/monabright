import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

/**
 * The workspace aliases, for the test runner.
 *
 * The repo installs cleanly two ways — pnpm, which links the packages, and
 * npm at the root, which does not — and the tests have to pass either way.
 * These mirror the `paths` in tsconfig.json, so a package added there gets
 * added here too.
 */
const pkg = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@monabright/shared': pkg('shared'),
      '@monabright/knowledge': pkg('knowledge'),
      '@monabright/db': pkg('db'),
      '@monabright/blocks': pkg('blocks'),
      '@monabright/messaging': pkg('messaging'),
      '@monabright/agents': pkg('agents'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    // The Coach surface suite asserts that a missing key means demo mode, so
    // a stray .env.local must not leak a real key into the run.
    env: { ANTHROPIC_API_KEY: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' },
  },
});
