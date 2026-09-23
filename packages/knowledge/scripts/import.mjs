/**
 * Turns the two source documents into typed data modules.
 *
 * Run with `npm run import -w @monabright/knowledge` after a new dataset is
 * pulled. Nothing reads the source text at runtime — this emits TypeScript, so
 * a malformed dataset is a build failure rather than a Coach that quietly
 * knows less than it should.
 *
 * The source files are the text of the two documents, one entry per block:
 *
 *   kb-qa.source.txt            WFG-XXX-000, then Q: A: Tags: Source: Status:
 *   workflow-library.source.txt WFB-XXX-000, then Title: ... Status:
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const data = join(here, '..', 'data');
const src = join(here, '..', 'src');

const KB_STATUSES = ['stated', 'verify', 'conflict', 'derived', 'observed', 'pending_interview'];
const BUILD_STATUSES = ['built', 'draft', 'suggested'];
const KINDS = ['RUL', 'OBJ', 'ARC', 'SCN', 'CHK', 'GOT', 'NXT'];

/** Labelled fields a workflow entry may carry. Longest first: "Rules" has to
 *  win over "Rule", and "Use when" is two words. */
const WF_FIELDS = [
  'Title', 'Use when', 'Known tradeoff', 'Rules', 'Rule', 'Trigger', 'Shape',
  'Steps', 'Exit', 'Pitfalls', 'Why', 'Exception', 'Fields', 'Setup', 'Note',
  'Check', 'Tags', 'List', 'Order', 'Build', 'Idea', 'Detail', 'Variations',
  'Stages', 'Values', 'Tools', 'Scope',
  'Status',
];
const WF_FIELD_RE = new RegExp(`\\b(${WF_FIELDS.join('|')}):\\s*`, 'g');

/** A document is a run of blocks, each opened by an ID alone on a line. */
function blocks(text, idRe) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (idRe.test(line.trim())) {
      if (cur) out.push(cur);
      cur = { id: line.trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) out.push(cur);
  // Line breaks in the source are page layout, not meaning. Flattening here
  // means a field that wrapped mid-sentence parses the same as one that did not.
  return out.map((b) => ({
    id: b.id,
    body: b.lines.join('\n').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim(),
  }));
}

function version(text, label) {
  const m = text.match(/Version\s+([\d.]+)/);
  if (!m) throw new Error(`${label}: no "Version N.N" line found in the source document`);
  return m[1];
}

function fail(problems, label) {
  if (!problems.length) return;
  console.error(`\n${label}: ${problems.length} entries could not be read:\n`);
  for (const p of problems) console.error(`  ${p}`);
  console.error('\nNothing was written. Fix the source document and run again.\n');
  process.exit(1);
}

// ---------------------------------------------------------------- knowledge

const kbText = readFileSync(join(data, 'kb-qa.source.txt'), 'utf8');
const kbVersion = version(kbText, 'knowledge base');
const kbProblems = [];

const kb = blocks(kbText, /^WFG-[A-Z]+-\d+$/)
  .map((b) => {
    const qa = b.body.match(/^Q:\s*(.*?)\s+A:\s*(.*)$/s);
    const tags = b.body.match(/\bTags:\s*(.*?)\s+Source:/s);
    const source = b.body.match(/\bSource:\s*(.*?)\s+Status:/s);
    const status = b.body.match(/\bStatus:\s*(\w+)/);

    if (!qa) return kbProblems.push(`${b.id}: no "Q: ... A: ..." pair`), null;
    if (!tags) return kbProblems.push(`${b.id}: no Tags field`), null;
    if (!source) return kbProblems.push(`${b.id}: no Source field`), null;
    if (!status) return kbProblems.push(`${b.id}: no Status field`), null;
    if (!KB_STATUSES.includes(status[1])) {
      return kbProblems.push(`${b.id}: unknown status "${status[1]}"`), null;
    }

    return {
      id: b.id,
      topic: b.id.split('-')[1],
      question: qa[1].trim(),
      // The answer runs to the Tags field. Cutting there rather than at the
      // end of the block keeps the trailing metadata out of what gets quoted.
      answer: qa[2].replace(/\s*Tags:.*$/s, '').trim(),
      tags: tags[1].split(/,\s*/).map((t) => t.trim()).filter(Boolean),
      source: source[1].trim(),
      status: status[1],
    };
  })
  .filter(Boolean);

fail(kbProblems, 'knowledge base');

// ---------------------------------------------------------------- workflows

const wfText = readFileSync(join(data, 'workflow-library.source.txt'), 'utf8');
const wfVersion = version(wfText, 'workflow library');
const wfProblems = [];

const workflows = blocks(wfText, /^WFB-[A-Z]+-\d+$/)
  .map((b) => {
    const fields = {};
    const hits = [...b.body.matchAll(WF_FIELD_RE)];
    hits.forEach((h, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].index : b.body.length;
      fields[h[1]] = b.body.slice(h.index + h[0].length, end).trim();
    });

    const kind = b.id.split('-')[1];
    if (!KINDS.includes(kind)) return wfProblems.push(`${b.id}: unknown kind "${kind}"`), null;
    if (!fields.Title) return wfProblems.push(`${b.id}: no Title field`), null;
    if (!fields.Status) return wfProblems.push(`${b.id}: no Status field`), null;

    // Status sometimes trails other prose on the same line in the source.
    const status = BUILD_STATUSES.find((s) => fields.Status.startsWith(s));
    if (!status) return wfProblems.push(`${b.id}: unknown status "${fields.Status}"`), null;

    const { Title, Status, ...rest } = fields;
    return { id: b.id, kind, title: Title, status, fields: rest };
  })
  .filter(Boolean);

fail(wfProblems, 'workflow library');

// ------------------------------------------------------------------- output

const banner = (what, ver, count) => `/**
 * GENERATED — do not edit.
 *
 * ${what}, version ${ver}. ${count} entries.
 * Produced by scripts/import.mjs from data/. Change the source document and
 * run \`npm run import -w @monabright/knowledge\`.
 */`;

writeFileSync(
  join(src, 'kb.data.ts'),
  `${banner('WFG Agent Coach Knowledge Base', kbVersion, kb.length)}
import type { KbEntry } from './types.js';

export const KB_VERSION = ${JSON.stringify(kbVersion)};

export const KB_ENTRIES: KbEntry[] = ${JSON.stringify(kb, null, 2)};
`,
);

writeFileSync(
  join(src, 'workflows.data.ts'),
  `${banner('Workflow Build Library', wfVersion, workflows.length)}
import type { WorkflowEntry } from './types.js';

export const WORKFLOWS_VERSION = ${JSON.stringify(wfVersion)};

export const WORKFLOW_ENTRIES: WorkflowEntry[] = ${JSON.stringify(workflows, null, 2)};
`,
);

const byStatus = (rows) =>
  Object.entries(rows.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {}))
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');

console.log(`knowledge base  v${kbVersion}  ${kb.length} entries  (${byStatus(kb)})`);
console.log(`workflow library v${wfVersion}  ${workflows.length} entries  (${byStatus(workflows)})`);
