import { describe, expect, it } from 'vitest';
import {
  coachKnowledgePrompt,
  builderKnowledgePrompt,
  countsByStatus,
  guardrail,
  interviewQuestions,
  ownerQuestions,
  researchQuestions,
  kbEntries,
  kbEntry,
  lookup,
  matchScenario,
  messagingRules,
  planForShape,
  patterns,
  suggestions,
  PATTERN_SUPPORT,
  PLATFORM_SPECIFIC,
  workflowEntries,
  type BusinessShape,
} from '../packages/knowledge/src/index.js';

/**
 * The datasets, and the rules that make them safe to hand to a model.
 *
 * The knowledge base is not dangerous because it is wrong — it is careful
 * about what it knows. It is dangerous because 192 entries the portal states
 * and 23 entries the portal cannot answer read identically once a model is
 * holding them. These tests pin the machinery that keeps them apart.
 */

describe('the datasets load', () => {
  it('parses every knowledge entry', () => {
    expect(kbEntries().length).toBe(279);
  });

  it('parses every workflow entry', () => {
    expect(workflowEntries().length).toBe(58);
  });

  it('keeps the status distribution the dataset was published with', () => {
    const counts = countsByStatus();
    expect(counts.stated).toBe(192);
    expect(counts.pending_interview).toBe(23);
    expect(counts.conflict).toBe(3);
  });
});

describe('status decides what may be said', () => {
  it('never hands back an answer for a pending_interview entry', () => {
    // These are questions. Returning the "[pending interview]" placeholder as
    // an answer is an invitation to fill it in, which is the one thing the
    // dataset says not to do.
    const unanswerable = kbEntries().filter((e) => e.status === 'pending_interview');
    for (const e of unanswerable) {
      const [hit] = lookup({ query: e.question, limit: 20 }).filter((r) => r.id === e.id);
      if (!hit) continue;
      expect(hit.answer).toBe('');
      expect(hit.quotable).toBe(false);
      expect(hit.caveat).toMatch(/question you have to ask/i);
    }
  });

  it('attaches a caveat to anything disputed or inferred', () => {
    for (const status of ['verify', 'conflict', 'derived', 'observed'] as const) {
      const entry = kbEntries().find((e) => e.status === status);
      if (!entry) continue;
      const hit = lookup({ query: entry.question, limit: 20 }).find((r) => r.id === entry.id);
      expect(hit?.caveat, `${status} entries must carry a caveat`).toBeTruthy();
    }
  });

  it('lets a stated entry through clean, with its source page', () => {
    const hit = kbEntry('WFG-COMP-011');
    expect(hit?.status).toBe('stated');
    const [found] = lookup({ query: 'auto dialer text messages ringless voicemail' });
    expect(found.id).toBe('WFG-COMP-011');
    expect(found.answer).toMatch(/prohibits/i);
    expect(found.caveat).toBeNull();
    expect(found.source).toBe('/wfg-advertising-guidelines');
  });
});

describe('guardrails', () => {
  it('refuses to reach for a commission number', () => {
    for (const q of [
      'what commission percentage do I get at 85',
      'how much does an SMD make',
      'what will I earn next year',
    ]) {
      expect(guardrail(q)?.id, q).toBe('earnings');
    }
  });

  it('refuses tax, legal and product advice', () => {
    expect(guardrail('is IUL taxable')?.id).toBe('advice');
    expect(guardrail('which product should I sell them')?.id).toBe('advice');
  });

  it('stays neutral on other agencies', () => {
    expect(guardrail('is WFG better than Primerica')?.id).toBe('other_agency');
  });

  it('leaves an ordinary question alone', () => {
    expect(guardrail('what happens when a lead does not pick up')).toBeNull();
    expect(guardrail('how many states are you licensed in')).toBeNull();
  });
});

describe('lookup', () => {
  it('finds the entry a question is actually about', () => {
    expect(lookup({ query: 'chargeback window policy lapse' })[0].topic).toBe('COM');
    expect(lookup({ query: 'continuing education deadline' })[0].topic).toBe('CE');
    expect(lookup({ query: 'hot states licensing' })[0].topic).toBe('LIC');
  });

  it('narrows to a section when asked', () => {
    const hits = lookup({ query: 'points', topic: 'PTS' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.topic === 'PTS')).toBe(true);
  });

  it('returns nothing rather than a bad guess', () => {
    expect(lookup({ query: 'zzzz qqqq vvvv' })).toEqual([]);
  });
});

describe('the interview agenda', () => {
  it('is the questions the portal cannot answer', () => {
    const questions = interviewQuestions();
    expect(questions.length).toBe(22);
    expect(questions.every((q) => q.id.startsWith('WFG-INT-'))).toBe(true);
  });

  it('keeps research questions out of a client conversation', () => {
    /**
     * These are written in the third person — what do AGENTS call their career
     * stages, which portal screens do AGENTS ignore — because they are a
     * backlog for whoever is developing this product, gathered across many
     * agents over time. Asking a business owner one of them is asking them to
     * help write our prompt, during the hour they set aside to get a CRM.
     */
    const prompt = coachKnowledgePrompt();
    expect(researchQuestions().length).toBeGreaterThan(0);
    for (const q of researchQuestions()) expect(prompt).not.toContain(q.question);
  });

  it('carries the ones that shape this owner build', () => {
    const prompt = coachKnowledgePrompt();
    for (const q of ownerQuestions()) expect(prompt).toContain(q.question);
  });

  it('does not present them as more ground to get through', () => {
    /**
     * The regression this guards, and it was a real one. Almost every
     * interview question sharpens a topic the Coach already covers, so
     * framing them as a second checklist turns a sixteen-turn conversation
     * into a twenty-five-turn interrogation — worse for the owner, and more
     * expensive per run.
     */
    const prompt = coachKnowledgePrompt();
    expect(prompt).toMatch(/NOT extra ground to cover/);
    expect(prompt).toMatch(/never turn the conversation\s+into a questionnaire/i);
  });

  it('tells her a lookup is a pause the agent sits through', () => {
    // Latency, not cost. Each lookup is a round trip, and on a voice call that
    // pause is the whole experience.
    const prompt = coachKnowledgePrompt();
    expect(prompt).toMatch(/Do not look things up to make a question sharper/);
  });

  it('tells the Coach what each section holds without holding the answers', () => {
    const prompt = coachKnowledgePrompt();
    // The index and the playbook are in. The 192 stated answers are not — that
    // is what the lookup tool is for, and what keeps the status enforceable.
    expect(prompt).toContain('COMP');
    expect(prompt.length).toBeLessThan(20_000);
  });
});

describe('the workflow library', () => {
  it('never offers a pattern nobody has built', () => {
    expect(suggestions().length).toBe(7);
    const offered = patterns().map((p) => p.id);
    for (const s of suggestions()) expect(offered).not.toContain(s.id);
  });

  it('knows which patterns this product can actually fire', () => {
    // Every pattern is classified. An unclassified one would reach the Builder
    // as a shape it could plan and the runtime could never start.
    for (const p of patterns()) expect(PATTERN_SUPPORT[p.id], p.id).toBeTruthy();
  });

  it('keeps blocked patterns out of the Builder prompt', () => {
    const prompt = builderKnowledgePrompt();
    const blocked = Object.entries(PATTERN_SUPPORT).filter(([, s]) => s.support === 'blocked');
    expect(blocked.length).toBeGreaterThan(0);
    for (const [id] of blocked) expect(prompt).not.toContain(id);
  });

  it('carries the rules and the gotchas that are about the work', () => {
    const prompt = builderKnowledgePrompt();
    // Copy comes from the owner, and a text has no button. Both survive.
    expect(prompt).toContain('WFB-RUL-011');
    expect(prompt).toContain('WFB-GOT-005');
  });

  it('says nothing about the CRM the library was written on', () => {
    /**
     * The library is a GoHighLevel document in places — stage tags, the Stop
     * on Response setting, Custom Values, Find Opportunity. None of it is
     * reachable from this action catalog, and an instruction the Builder
     * cannot follow is worse than no instruction: it either ignores it or
     * invents something to satisfy it.
     *
     * This is the test that keeps it out, because the way it comes back is
     * someone adding a rule to the prompt without reading where it came from.
     */
    const prompt = builderKnowledgePrompt();
    for (const term of [
      'GoHighLevel',
      'Stop on Response',
      'Custom Value',
      'Find Opportunity',
      'Create Task',
      'stage tag',
      'Tag added',
      'Settings tab',
    ]) {
      expect(prompt, `"${term}" reached the Builder`).not.toContain(term);
    }
  });

  it('keeps the dropped entries, and says why each was dropped', () => {
    // Dropped from the prompt, not from the dataset — the accounts already
    // running on that CRM are real and somebody will need these.
    expect(Object.keys(PLATFORM_SPECIFIC).length).toBeGreaterThan(10);
    for (const [id, why] of Object.entries(PLATFORM_SPECIFIC)) {
      expect(workflowEntries().some((e) => e.id === id), `${id} is not in the dataset`).toBe(true);
      expect(why.length).toBeGreaterThan(10);
    }
  });
});

describe('the scenario matrix', () => {
  const base: BusinessShape = {
    owners: 1,
    recruiting: false,
    booksAppointments: true,
    runsEvents: false,
    country: 'US',
    partTime: false,
  };

  it('matches a solo advisor', () => {
    expect(matchScenario(base).scenarioId).toBe('WFB-SCN-001');
  });

  it('matches a two owner team, and says what changes', () => {
    const m = matchScenario({ ...base, owners: 2 });
    expect(m.scenarioId).toBe('WFB-SCN-002');
    expect(m.notes.join(' ')).toMatch(/lead source/i);
  });

  it('gives a part time agent the smaller build', () => {
    const m = matchScenario({ ...base, partTime: true });
    expect(m.scenarioId).toBe('WFB-SCN-006');
    expect(m.patternIds).not.toContain('WFB-ARC-008');
  });

  it('adds the recruit side for a team leader without dropping the client side', () => {
    const m = matchScenario({ ...base, recruiting: true });
    expect(m.patternIds).toContain('WFB-ARC-012');
    expect(m.patternIds).toContain('WFB-ARC-001');
  });

  it('flags a non-US build rather than reusing the US one', () => {
    const m = matchScenario({ ...base, country: 'CA' });
    expect(m.notes.join(' ')).toMatch(/Do not reuse US portal links/);
  });

  it('separates what can be built now from what cannot', () => {
    const plan = planForShape(base);
    expect(plan.ready.length).toBeGreaterThan(0);
    expect(plan.notYet.length).toBeGreaterThan(0);
    // Every deferred pattern says why, in terms an owner can read.
    for (const n of plan.notYet) expect(n.missing.length).toBeGreaterThan(10);
  });
});

describe('what the portal says about outbound messaging', () => {
  /**
   * The load-bearing one. This product provisions SMS and email follow-up, and
   * the agency's own portal prohibits solicitation by text and mass email.
   * Whatever is decided about that, it must not be decided by accident — so
   * the rules are reachable as a set rather than buried among 279 entries.
   */
  it('is reachable as a set', () => {
    const rules = messagingRules().map((r) => r.id);
    expect(rules).toEqual([
      'WFG-COMP-009',
      'WFG-COMP-010',
      'WFG-COMP-011',
      'WFG-COACH-007',
    ]);
  });

  it('still says what it says', () => {
    const texting = messagingRules().find((r) => r.id === 'WFG-COMP-011');
    expect(texting?.answer).toMatch(/prohibits/i);
    expect(texting?.answer).toMatch(/text messages/i);
  });
});
