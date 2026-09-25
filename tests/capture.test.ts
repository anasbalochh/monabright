import { beforeEach, describe, expect, it } from 'vitest';
import { handle } from '../packages/web/server/routes.js';

/**
 * The lead capture form, and the consent it records.
 *
 * Two of the six carrier rejection causes in the brief are decided on this
 * page, so they are pinned here rather than trusted to a comment:
 *
 *   - consent boxes must not be pre-ticked, and must not be required
 *   - a text must never go out before consent was given
 *
 * The second is enforced in sendSms(), but it is only enforceable because the
 * row this page writes exists. A form that captured a lead without recording
 * what they were shown would leave the send gate with nothing to check.
 */

const call = async (method: string, path: string, body?: unknown, headers = {}) => {
  const reply = await handle(method, path, body ?? null, headers);
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

/** Walks a full interview and build, and returns the published form URL. */
async function buildAndPublish() {
  const started = (await call('POST', '/api/sessions', {})).body as any;
  const answers = [
    'Tunde Adeyemi',
    'six years writing, level 85%',
    'licensed in TX, OK and LA',
    'mostly IUL, some final expense',
    'yes, 4 agents under me',
    'mostly bought leads from a vendor, about 25 a week, plus referrals',
    'I call twice, maybe text once, and then honestly they just sit there',
    'a spreadsheet and my phone',
    'both text and email, and yes I book appointments',
    'write 150 more cases',
    'CE is due soon, next month I think',
    'Adeyemi Financial Services',
    'sole proprietor, just me',
    'tunde@adeyemifin.com, 214-555-0138',
    '4820 Preston Rd, Plano, TX 75024',
    'no, I do not have a website',
  ];
  let view = started;
  for (const a of answers) {
    view = (await call('POST', `/api/sessions/${started.id}/turn`, { message: a })).body as any;
  }
  await call('POST', `/api/sessions/${started.id}/diagnosis`, { diagnosis: view.draft });
  await call('POST', `/api/sessions/${started.id}/plan`, {});
  const built = (await call('POST', `/api/sessions/${started.id}/build`, {})).body as any;
  return { id: started.id as string, formUrl: built.formUrl as string, built };
}

let ctx: Awaited<ReturnType<typeof buildAndPublish>>;
beforeEach(async () => {
  ctx = await buildAndPublish();
});

describe('the build publishes a form a real lead can reach', () => {
  it('gives the owner a public URL', () => {
    expect(ctx.formUrl).toMatch(/^\/f\/[a-z0-9]{4,}$/);
  });

  it('serves it as a page, not JSON', async () => {
    const page = await call('GET', ctx.formUrl);
    expect(page.status).toBe(200);
    expect(page.headers?.['content-type']).toContain('text/html');
    expect(page.text).toContain('<form');
  });

  it('404s an unknown key instead of leaking anything', async () => {
    const page = await call('GET', '/f/deadbeef');
    expect(page.status).toBe(404);
  });
});

describe('the consent boxes cannot cause a carrier rejection', () => {
  it('renders both boxes unticked', async () => {
    const html = (await call('GET', ctx.formUrl)).text ?? '';
    const boxes = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box).not.toMatch(/\bchecked\b/);
  });

  it('renders both boxes optional', async () => {
    const html = (await call('GET', ctx.formUrl)).text ?? '';
    const boxes = html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
    for (const box of boxes) expect(box).not.toMatch(/\brequired\b/);
  });

  it('shows the marketing and the non-marketing box separately', async () => {
    const html = (await call('GET', ctx.formUrl)).text ?? '';
    expect(html).toContain('consent_marketing');
    expect(html).toContain('consent_transactional');
  });

  it('shows the wording the build generated, not a placeholder', async () => {
    const html = (await call('GET', ctx.formUrl)).text ?? '';
    // consent.enable refuses to publish without these, so they must reach the page.
    expect(html).toMatch(/STOP/);
    expect(html).toMatch(/HELP/);
  });
});

describe('a lead is captured whether or not they consent', () => {
  const post = (url: string, body: unknown) =>
    call('POST', `/api${url}`, body, { 'user-agent': 'vitest', 'x-forwarded-for': '203.0.113.9' });

  it('accepts someone who ticked nothing — requiring consent is itself a rejection cause', async () => {
    const res = await post(ctx.formUrl, { first_name: 'Dana', phone: '214-555-0101' });
    expect(res.status).toBe(200);

    const board = (await call('GET', `/api/sessions/${ctx.id}/leads`)).body as any;
    const dana = board.leads.find((l: any) => l.name === 'Dana');
    expect(dana).toBeTruthy();
    // Captured, but on record as not textable.
    expect(dana.consents.every((c: any) => c.granted === false)).toBe(true);
  });

  it('records a decline as evidence, not as silence', async () => {
    await post(ctx.formUrl, { first_name: 'Dana', phone: '214-555-0101' });
    const board = (await call('GET', `/api/sessions/${ctx.id}/leads`)).body as any;
    const dana = board.leads.find((l: any) => l.name === 'Dana');
    // Two boxes shown, each answer recorded for both channels the box names
    // ("Text or email me") — "we asked and they said no".
    expect(dana.consents).toHaveLength(4);
    expect([...new Set(dana.consents.map((c: any) => c.kind))].sort()).toEqual(['marketing', 'transactional']);
    expect([...new Set(dana.consents.map((c: any) => c.channel))].sort()).toEqual(['email', 'sms']);
    expect(dana.consents.every((c: any) => c.granted === false)).toBe(true);
  });

  it('records what was on screen, not just a boolean', async () => {
    await post(ctx.formUrl, { first_name: 'Ade', phone: '214-555-0102', consent_marketing: 'yes' });
    const board = (await call('GET', `/api/sessions/${ctx.id}/leads`)).body as any;
    const ade = board.leads.find((l: any) => l.name === 'Ade');
    const marketing = ade.consents.find((c: any) => c.kind === 'marketing');
    expect(marketing.granted).toBe(true);
    expect(marketing.textShown).toMatch(/STOP/);
    expect(marketing.source).toMatch(/^form:/);
  });

  it('keeps the two consents independent', async () => {
    await post(ctx.formUrl, {
      first_name: 'Ola',
      phone: '214-555-0103',
      consent_transactional: 'yes',
    });
    const board = (await call('GET', `/api/sessions/${ctx.id}/leads`)).body as any;
    const ola = board.leads.find((l: any) => l.name === 'Ola');
    expect(ola.consents.find((c: any) => c.kind === 'marketing').granted).toBe(false);
    expect(ola.consents.find((c: any) => c.kind === 'transactional').granted).toBe(true);
  });

  it('lands the lead in the first stage of the pipeline that was built', async () => {
    await post(ctx.formUrl, { first_name: 'Dana', phone: '214-555-0101' });
    const board = (await call('GET', `/api/sessions/${ctx.id}/leads`)).body as any;
    const dana = board.leads.find((l: any) => l.name === 'Dana');
    expect(dana.stage).toBe(board.stages[0]);
    expect(dana.sample).toBe(false);
  });

  it('refuses a submission with no name', async () => {
    const res = await post(ctx.formUrl, { phone: '214-555-0104' });
    expect(res.status).toBe(400);
  });

  it('refuses a submission to a dead form', async () => {
    const res = await call('POST', '/api/f/deadbeef', { first_name: 'Nobody' });
    expect(res.status).toBe(400);
  });
});
