import { describe, expect, it } from 'vitest';
import { renderForContact } from '../packages/messaging/src/runner.js';

/**
 * A lead reads their own name, never the placeholder.
 *
 * Found in production: follow-up rows for real leads read "Hi {first_name},"
 * — the runner rendered the owner's alerts and sent the lead's messages raw.
 */
describe('a message to a lead', () => {
  it('carries their first name', () => {
    expect(renderForContact('Hi {first_name}, quick one.', { first_name: 'Olivia' } as never)).toBe(
      'Hi Olivia, quick one.',
    );
  });

  it('also when the Builder wrote the double-brace form', () => {
    expect(renderForContact('Hi {{first_name}}!', { first_name: 'James' } as never)).toBe('Hi James!');
  });

  it('and reads naturally when the name is not known', () => {
    expect(renderForContact('Hi {first_name},', { first_name: null } as never)).toBe('Hi there,');
  });
});
