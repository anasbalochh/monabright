/**
 * Boundary rules.
 *
 * These are the three rules from the plan that only hold if a machine checks
 * them. Every one of them is the kind of thing that quietly stops being true
 * under deadline pressure.
 */
import tsParser from '@typescript-eslint/parser';

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/*.d.ts', 'tsconfig.tsbuildinfo'] },
  {
    files: ['packages/**/*.ts', 'packages/**/*.tsx', 'apps/**/*.ts', 'tests/**/*.ts'],
    // Without a TypeScript parser eslint cannot read these files at all, and
    // the rules below silently check nothing. That is the failure mode these
    // rules exist to prevent, so the parser is not optional.
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'twilio',
              message:
                'Only packages/messaging may talk to a carrier. Send through sendSms(), ' +
                'which enforces campaign approval, consent, STOP, quiet hours and rate limits.',
            },
            {
              name: 'resend',
              message: 'Only packages/messaging may send email. Use the messaging package.',
            },
            {
              name: '@anthropic-ai/sdk',
              message:
                'Only packages/agents may call the model API. Use runAgent(), so every call ' +
                'becomes a durable, replayable, cost-attributed agent_runs row.',
            },
          ],
          patterns: [
            {
              group: ['**/modules/*', '@monabright/modules/*'],
              message:
                'The core must not depend on a vertical module. Modules register with the ' +
                'core through a declared interface. This rule is what makes a second ' +
                'vertical a new module rather than a rebuild.',
            },
          ],
        },
      ],
    },
  },
  // The packages that are allowed to hold those dependencies.
  {
    files: ['packages/messaging/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['packages/agents/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['packages/modules/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
];
