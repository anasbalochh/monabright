import { describe, expect, it, vi } from 'vitest';
import { formHtml } from '../packages/web/server/capture.js';

/**
 * What a lead sees when the form does not go through.
 *
 * The page's own script is run here against a page of four elements. With no
 * connection it used to do nothing at all: the lead pressed Send, saw nothing
 * and left, and the agent never knew.
 */
const html = formHtml({
  key: 'abcd2345', name: 'Get a quote', owner: 'Rivera Insurance', consentText: 'Texts.', transactionalText: 'Appointments.',
  fields: [{ key: 'name', label: 'Name', required: true }],
});
const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;

function open(answer: () => Promise<{ ok: boolean; json(): Promise<unknown> }>) {
  const asked: string[] = [];
  const button = { disabled: false, textContent: 'Send' };
  const problem = { textContent: '' };
  const classes: string[] = [];
  let press: (e: unknown) => Promise<void> = async () => {};
  const form = { addEventListener: (_: string, fn: typeof press) => (press = fn), querySelector: () => button };
  const page = {
    getElementById: (id: string) => ({ f: form, problem, card: { classList: { add: (c: string) => classes.push(c) } } })[id],
  };
  const FormDataFake = class { entries() { return [['name', 'Eve']]; } };
  new Function('document', 'fetch', 'FormData', script)(page, (url: string) => (asked.push(url), answer()), FormDataFake);
  return { send: () => press({ preventDefault() {}, target: form }), asked, button, problem, classes };
}
const reply = (ok: boolean, body: unknown) => async () => ({ ok, json: async () => body });

describe('the public form', () => {
  it('thanks them once it is in', async () => {
    const p = open(reply(true, { ok: true }));
    await p.send();
    expect([p.asked, p.classes, p.problem.textContent]).toEqual([['/api/f/abcd2345'], ['ok'], '']);
  });

  it('says on the page what is wrong, and lets them try again', async () => {
    expect(html).toMatch(/id="problem"[^>]*role="alert"/);
    const p = open(reply(false, { error: 'That phone number does not look right.' }));
    await p.send();
    expect([p.problem.textContent, p.button.disabled, p.button.textContent, p.classes]).toEqual(['That phone number does not look right.', false, 'Send', []]);
  });

  it('says so when there is no connection, or no words came back', async () => {
    const offline = open(async () => { throw new TypeError('Failed to fetch'); });
    await offline.send();
    expect(offline.problem.textContent).toMatch(/check your internet connection/i);
    expect(offline.button.disabled).toBe(false);
    const broken = open(async () => ({ ok: false, json: async () => { throw new SyntaxError('<html>'); } }));
    await broken.send();
    expect(broken.problem.textContent).toMatch(/try again/);
  });

  it('is sent once for two quick presses', async () => {
    const p = open(reply(true, { ok: true }));
    await Promise.all([p.send(), p.send()]);
    expect(p.asked).toHaveLength(1);
  });
});

describe('the published form', () => {
  it('names the business even before its legal name is on file', async () => {
    const rows: Record<string, unknown[]> = {
      forms: [
        { id: 'f1', org_id: 'o1', name: 'Get a quote', fields: [], consent_text: '', public_key: 'abcd2345' },
        { org_id: 'o1', slug: 'consent', consent_text: 'Texts.', transactional_text: null },
      ],
      orgs: [{ id: 'o1', name: 'Rivera Insurance', legal_name: null }],
    };
    vi.doMock('@supabase/supabase-js', () => ({
      createClient: () => ({
        from: (table: string) => {
          let found = rows[table]!;
          const q = {
            select: () => q,
            eq: (k: string, v: unknown) => ((found = found.filter((r) => (r as Record<string, unknown>)[k] === v)), q),
            maybeSingle: async () => ({ data: found[0] ?? null, error: null }),
          };
          return q;
        },
      }),
    }));
    vi.stubEnv('SUPABASE_URL', 'http://localhost');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test');
    vi.resetModules();
    const { publicFormByKey } = await import('../packages/web/server/public-form.js');
    const form = await publicFormByKey('abcd2345');
    vi.unstubAllEnvs();
    expect(form?.business.legalName).toBe('Rivera Insurance');
    expect(form?.transactionalText).toContain('Rivera Insurance');
  });
});
