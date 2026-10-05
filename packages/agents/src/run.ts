import Anthropic from '@anthropic-ai/sdk';
import { classifyModelError } from './errors.js';
import type { OrgDb } from '@monabright/db';
import { costUsd, modelFor, supportsEffort, type Task } from './models.js';

/**
 * The agent run loop.
 *
 * Every model call in this product goes through here, and every call becomes
 * a durable agent_runs row: messages, tool calls, tokens, cost, latency.
 * Nothing calls the Anthropic API outside this module.
 *
 * That one constraint buys replay when a build goes wrong, a support view of
 * exactly what the Coach was told, per-tenant cost attribution, and an eval
 * corpus that accumulates from real usage.
 */

// Constructed on first call, not on import. Importing this module must stay
// free of side effects and free of env requirements — the web layer imports
// the Coach's types and draft state on every request, including in modes that
// never reach the model. A missing key should fail where the call is made,
// with a clear message, not at process start.
let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) {
    // An organization-scoped key does not say which workspace to bill, so the
    // API asks for it as a header. A workspace-scoped key already carries it
    // and needs nothing. Supporting both means a key that works in the console
    // works here, rather than failing on the first call with a 400.
    const workspace = process.env.ANTHROPIC_WORKSPACE_ID;
    client = new Anthropic({
      apiKey: requireEnv('ANTHROPIC_API_KEY'),
      ...(workspace ? { defaultHeaders: { 'anthropic-workspace-id': workspace } } : {}),
    });
  }
  return client;
}

/**
 * Can this deployment reach the model at all?
 *
 * Here rather than in the web package because this is the only module allowed
 * to hold the SDK, and a readiness check is not a reason to make a second one.
 *
 * It lists models, which costs nothing — no tokens, no spend row, nothing to
 * cap. That matters: a readiness endpoint that spent money would be a
 * readiness endpoint somebody eventually turns off, and then nobody can tell
 * a wrong key from an unreachable one until a customer clicks Start.
 *
 * Throws with whatever the provider said. "Invalid API key" and "fetch failed"
 * send you to two different places.
 */
export async function pingModel(): Promise<string> {
  const list = await anthropic().models.list({ limit: 1 });
  return list.data[0]?.id ?? 'no models listed';
}

/**
 * A spending cap, read so that a mistake cannot switch it off.
 *
 * Number('a10') is NaN, and NaN > 0 is false — so a cap mistyped in a hosting
 * dashboard used to mean no cap at all. That nearly happened: a Vercel edit
 * box took a stray keystroke and held 'a10' until it was checked. Anything
 * that is not a real non-negative number now falls back to the safe default.
 * 0 set on purpose still means unlimited.
 */
function capFrom(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema. Generate from Zod at the call site. */
  input_schema: Anthropic.Tool.InputSchema;
  run(input: unknown): Promise<unknown>;
}

export interface RunOptions {
  db: OrgDb;
  task: Task;
  agent: string;
  channel?: 'text' | 'voice';
  /** Large and stable. Cached — see the note on cache stability below. */
  system: string;
  messages: Anthropic.MessageParam[];
  tools?: Tool[];
  maxTurns?: number;
  maxTokens?: number;
  /**
   * Ends the run as soon as a tool call has produced the result it was for.
   *
   * Without it the loop goes on until the model stops calling tools, and a
   * model that has just been told "accepted" sometimes submits again anyway.
   * Measured on the Builder: a plan was accepted on the third call and a
   * fourth was made, written in full, and rejected — a wasted round trip on
   * the one request that was already too slow for its host.
   */
  stopWhen?: (toolName: string, result: unknown) => boolean;
  /**
   * The run's output is a tool call, so ending in prose earns one reminder.
   *
   * Seen on the Builder: Haiku wrote 780 tokens describing the plan it would
   * build and ended its turn without submitting it — a finished,
   * successful-looking run with no plan.
   *
   * Not a forced tool_choice, which was tried and measured worse. Forced to
   * call the tool straight away, Haiku skipped the prose in which it had been
   * narrowing the scope, and submitted every pattern it was shown: 22 to 25
   * actions against a limit of 20, three and four rejections in a row, one
   * run with no plan at the end of 93 seconds. The prose is where the choosing
   * happens; the reminder keeps it and still gets the call.
   */
  mustCallTool?: boolean;
  /**
   * Tools that only record. When a response already says something to the
   * person and every tool it calls is one of these, the run ends with that
   * text once the tools have run — there is nothing the tool results could
   * change about what was said.
   *
   * The Coach wrote its notes, waited for "ok", and only then wrote its
   * reply: two model round trips per turn, the second one to learn nothing.
   * Measured at 4–5 s per turn with half of it spent on that second call.
   */
  recordOnlyTools?: string[];
  /**
   * How hard the model should think before answering.
   *
   * Not a tuning knob — it is the difference between an answer and nothing.
   * Thinking is output tokens, and with no ceiling the model can spend the
   * ENTIRE budget reasoning and stop before it emits the tool call it was
   * reasoning about. That is what happened to the Builder: 16,000 output
   * tokens, one thinking block, no plan, $0.16, twice.
   *
   * These models think adaptively, so the lever is effort rather than a token
   * budget — the API says so itself if you try to set one.
   */
  effort?: 'low' | 'medium' | 'high';
  /**
   * The model call itself, so the loop around it can be tested.
   *
   * The same seam sendSms and both sweeps have. It exists because the things
   * worth checking here — a response cut off at max_tokens, a spend cap
   * reached between turns — are invisible from outside and cost real money to
   * reproduce against the API.
   */
  create?: (
    req: Anthropic.MessageCreateParamsNonStreaming,
  ) => Promise<Anthropic.Message>;
}

/**
 * Refused because the workspace has spent its daily allowance.
 *
 * A distinct type so callers can tell "we ran out of budget" from "the model
 * failed" — one is a business decision to surface to the owner, the other is
 * an incident.
 */
export class SpendCapReached extends Error {
  readonly code = 'spend_cap_reached';
}

export interface RunResult {
  runId: string;
  text: string;
  messages: Anthropic.MessageParam[];
  costUsd: number;
  /**
   * The model ran out of room before it finished.
   *
   * Worth a field of its own because of how it looks when it is not one: the
   * Builder's plan was cut off at exactly 4,096 output tokens, so the
   * submit_plan call never arrived, the run recorded "ok" because nothing
   * threw, and the owner was told "the builder did not submit a valid plan".
   * True, useless, and it cost two Sonnet runs to find out why.
   */
  truncated?: boolean;
}

/**
 * Puts the cache breakpoint at the end of the conversation.
 *
 * The system block already carries a marker, but it is ~1K tokens. The
 * conversation is what grows, and on a 16-question interview it is what the
 * bill is made of: measured at 275K uncached input tokens across two test
 * conversations, $1.38 of a $2.86 total.
 *
 * Marking the LAST block means everything before it - system, tools, and every
 * prior turn - is a cache read at 0.1x on the next request. The marker moves
 * forward each turn, so each turn caches one turn more than the last.
 *
 * Returns a shallow copy: mutating the caller's array would leave stale
 * markers on earlier turns, and only the last one should carry it.
 */
function cacheTail(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages[messages.length - 1];
  if (!last) return messages;

  const mark = { type: 'ephemeral' as const };
  const content =
    typeof last.content === 'string'
      ? [{ type: 'text' as const, text: last.content, cache_control: mark }]
      : last.content.map((block, i) =>
          i === last.content.length - 1 ? { ...block, cache_control: mark } : block,
        );

  return [...messages.slice(0, -1), { ...last, content } as Anthropic.MessageParam];
}

export async function runAgent(opts: RunOptions): Promise<RunResult> {
  const model = modelFor(opts.task);
  const started = Date.now();
  const messages = [...opts.messages];
  const tools = opts.tools ?? [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  /*
   * The caps, checked BEFORE spending rather than read off a dashboard after.
   *
   * There are two, and for a long time there was only the per-org one — which
   * sounded right and protected nothing. Every Coach session mints a throwaway
   * org_id, so a per-org total is really a per-conversation total: it starts at
   * zero every time somebody says hello. Measured against the real table: 35
   * orgs, 209 calls, and the most any single org ever reached was $1.63 against
   * a $2 cap. It had never once fired.
   *
   * DAILY_USD_CAP is the one that actually guards the credit balance, because
   * it spans every org. ORG_DAILY_USD_CAP stays, and becomes meaningful once
   * orgs are real accounts rather than one per conversation — a tenant should
   * not be able to spend the whole deployment's budget.
   *
   * Unset means no cap, which is right on a dev machine and wrong in
   * production.
   */
  const midnightUtc = () => {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    return since.toISOString();
  };

  /**
   * How much this single run is allowed to spend.
   *
   * The caps above used to be checked once, here, and then the loop below ran
   * up to twelve API calls without looking again. That made them advisory: a
   * run starting at $9.99 of a $10 cap was waved through and could spend
   * whatever it liked, because nothing asked a second time.
   *
   * So the check produces a number rather than just a verdict — what is left
   * of the day's budget — and the loop stops when the run itself has spent it.
   * Computed once, from the queries already being made, so it costs nothing
   * extra per turn.
   */
  let headroomUsd = Infinity;

  /**
   * Ten dollars a day unless somebody says otherwise.
   *
   * The default used to be 0, which this code reads as no cap at all — so a
   * deployment that forgot to set the variable had no ceiling on spend, which
   * is the one setting that should fail closed. 0 set on purpose still means
   * unlimited; unset now means the owner's own figure.
   */
  const deploymentCap = capFrom(process.env.DAILY_USD_CAP, 10);
  if (deploymentCap > 0) {
    const spent = Number(
      await opts.db.rpcAcrossOrgs<number>('spend_since_all', { p_since: midnightUtc() }),
    );
    if (spent >= deploymentCap) {
      throw new SpendCapReached(
        `Daily spend cap reached: $${spent.toFixed(2)} of $${deploymentCap.toFixed(2)} across all ` +
          `conversations today. Raise DAILY_USD_CAP or wait for the day to roll over.`,
      );
    }
    headroomUsd = Math.min(headroomUsd, deploymentCap - spent);
  }

  const orgCap = capFrom(process.env.ORG_DAILY_USD_CAP, 10);
  if (orgCap > 0) {
    const spent = Number(
      await opts.db.rpcForOrg<number>('agent_spend_since', { p_since: midnightUtc() }),
    );
    if (spent >= orgCap) {
      throw new SpendCapReached(
        `Daily model spend cap reached for this workspace: ${spent.toFixed(2)} of ${orgCap.toFixed(2)}. ` +
          `Raise ORG_DAILY_USD_CAP or wait for the day to roll over.`,
      );
    }
    headroomUsd = Math.min(headroomUsd, orgCap - spent);
  }

  /**
   * And a ceiling on any single run, whatever the day's budget looks like.
   *
   * The daily caps stop a bad month. This stops a bad minute — one runaway
   * tool loop on the most expensive model, on a day that had plenty of budget
   * left, which is exactly the shape of the mistake nobody sees coming.
   *
   * Defaulted rather than left unset. A dev machine with no cap is how the
   * first surprise bill happens, and $1 is several times what any honest run
   * here costs: a whole Coach interview is about $0.29 across sixteen calls.
   */
  const runCap = capFrom(process.env.RUN_USD_CAP, 1);
  if (runCap > 0) headroomUsd = Math.min(headroomUsd, runCap);

  const { id: runId } = await opts.db.insert('agent_runs', {
    agent: opts.agent,
    channel: opts.channel ?? 'text',
    model,
    messages: [],
    status: 'running',
  });

  try {
    let reminded = false;
    for (let turn = 0; turn < (opts.maxTurns ?? 12); turn++) {
      const call = opts.create ?? ((req) => anthropic().messages.create(req));
      const res = await call({
        model,
        max_tokens: opts.maxTokens ?? 4096,
        // Only where the model accepts it — see supportsEffort(). A Haiku run
        // simply does not think, which is the point of putting work there.
        ...(opts.effort && supportsEffort(model)
          ? ({ thinking: { type: 'adaptive' }, output_config: { effort: opts.effort } } as object)
          : {}),

        // cache_control on the system block is what keeps the life insurance
        // knowledge layer from being re-billed on every turn. It only works
        // while the text is byte-identical, so the knowledge layer is treated
        // as a stable artifact — no interpolation, no trailing whitespace
        // drift, no reordered tool definitions.
        // An hour, not five minutes: the same prompt serves every agent, and
        // an agent who pauses to think must not pay to write it again.
        system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral', ttl: '1h' } }],
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.input_schema,
        })),
        // The breakpoint that actually matters, moved to the end of the
        // conversation on every turn. See cacheTail().
        messages: cacheTail(messages),
      });

      usage.input += res.usage.input_tokens;
      usage.output += res.usage.output_tokens;
      usage.cacheRead += res.usage.cache_read_input_tokens ?? 0;
      // Billed at 1.25x input for the 5-minute TTL. Leaving this out made
      // every cost figure this project produced an undercount.
      usage.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;

      messages.push({ role: 'assistant', content: res.content });

      /**
       * Has this run spent what it was allowed?
       *
       * Checked after every call rather than only at the start, because the
       * start is the one moment the answer is guaranteed to be yes. Breaking
       * out here rather than throwing is the same judgement the turn limit
       * makes below: the money is already spent, so throwing away the answer
       * loses the money AND the answer.
       */
      if (costUsd(model, usage) >= headroomUsd) {
        const cost = costUsd(model, usage);
        const text = res.content
          .filter((b): b is Anthropic.TextBlock => b.type === 'text')
          .map((b) => b.text)
          .join('');
        await finish(opts.db, runId, messages, usage, cost, started, 'ok');
        return {
          runId,
          text: text.trim() || 'Sorry — I need to stop there. Could you say that again?',
          messages,
          costUsd: cost,
        };
      }

      /**
       * Cut off mid-sentence.
       *
       * A response that hits max_tokens stops wherever it happens to be, which
       * for a tool call means the call never arrives at all. Nothing throws,
       * so without this the run is recorded as a success that produced
       * nothing, and whatever was waiting for the tool call reports its own
       * generic failure instead.
       */
      const truncated = res.stop_reason === 'max_tokens';

      const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');

      // Prose where a tool call was the job. Asked once, in the same run, to
      // submit what it just described. See mustCallTool for why this is a
      // reminder and not a forced tool choice.
      if (calls.length === 0 && opts.mustCallTool && !truncated && !reminded && tools.length > 0) {
        reminded = true;
        messages.push({
          role: 'user',
          content: `Now submit it: call ${tools.map((t) => t.name).join(' or ')}. Do not reply in prose.`,
        });
        continue;
      }

      if (calls.length === 0) {
        const text = res.content
          .filter((b): b is Anthropic.TextBlock => b.type === 'text')
          .map((b) => b.text)
          .join('');
        const cost = costUsd(model, usage);
        await finish(
          opts.db,
          runId,
          messages,
          usage,
          cost,
          started,
          'ok',
          truncated ? `cut off at max_tokens (${opts.maxTokens ?? 4096})` : undefined,
        );
        return { runId, text, messages, costUsd: cost, truncated };
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      let done = false;
      for (const call of calls) {
        const tool = tools.find((t) => t.name === call.name);
        if (!tool) {
          results.push({ type: 'tool_result', tool_use_id: call.id, content: `Unknown tool: ${call.name}`, is_error: true });
          continue;
        }
        try {
          const out = await tool.run(call.input);
          results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out ?? { ok: true }) });
          if (opts.stopWhen?.(call.name, out)) done = true;
        } catch (err) {
          // Tool errors are returned to the model, not thrown. A validation
          // failure is normal input here — the model corrects and retries.
          results.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: err instanceof Error ? err.message : String(err),
            is_error: true,
          });
        }
      }
      messages.push({ role: 'user', content: results });

      // The result it was for has arrived. Recorded and returned here rather
      // than after another model call that could only repeat it.
      if (done) {
        const cost = costUsd(model, usage);
        await finish(opts.db, runId, messages, usage, cost, started, 'ok');
        return { runId, text: '', messages, costUsd: cost };
      }

      // Already said what it had to say, and only took notes: done. See
      // recordOnlyTools. The words are the text of the response, or — when a
      // model put the notes first and has not spoken yet — the "say" field of
      // the notes themselves, which exists so that it never has to.
      const text = res.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();
      const said =
        text ||
        // The LAST call that speaks: a turn that saves a name and then takes
        // notes put "good to meet you" on the first and the real reply on the
        // second, and the first one was shown — twice, in production.
        [...calls]
          // The call that carries the conversation first: of a name saved and
          // notes taken in one turn, the notes' "say" is the reply. Seen by
          // the client: "Got it — Mona it is." shown instead of the answer.
          .sort((a, b) => Number(b.name === 'update_diagnosis') - Number(a.name === 'update_diagnosis'))
          .map((c) => (c.input as { say?: unknown } | null)?.say)
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
          ?.trim() ||
        '';
      const onlyRecorded =
        opts.recordOnlyTools?.length &&
        calls.every((c) => opts.recordOnlyTools!.includes(c.name)) &&
        !results.some((r) => r.is_error);
      if (onlyRecorded && said.length >= 12) {
        const cost = costUsd(model, usage);
        await finish(opts.db, runId, messages, usage, cost, started, 'ok');
        return { runId, text: said, messages, costUsd: cost };
      }
    }

    // The loop ran out of turns. Everything up to here is already paid for —
    // throwing it away costs the money AND loses the answer. Measured: two of
    // these burned $0.72, 28% of an eval run, for nothing.
    //
    // So return the last thing the agent actually said. A turn that ran long
    // is a worse answer; a turn that threw is no answer and a wasted bill.
    const salvaged = [...messages]
      .reverse()
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .find((t) => t.trim().length > 0);

    const cost = costUsd(model, usage);
    await finish(opts.db, runId, messages, usage, cost, started, 'ok');
    return {
      runId,
      text:
        salvaged ??
        'Sorry — I lost my thread there. Could you say that again?',
      messages,
      costUsd: cost,
    };
  } catch (err) {
    await finish(opts.db, runId, messages, usage, costUsd(model, usage), started, 'error', err);
    // The raw error is on the run row above. What goes up is the version a
    // person can act on, when there is one — see errors.ts.
    throw classifyModelError(err) ?? err;
  }
}

async function finish(
  db: OrgDb,
  runId: string,
  messages: Anthropic.MessageParam[],
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
  cost: number,
  started: number,
  status: 'ok' | 'error',
  err?: unknown,
): Promise<void> {
  await db.update('agent_runs', runId, {
    messages,
    input_tokens: usage.input,
    output_tokens: usage.output,
    cached_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite,
    cost_usd: cost,
    latency_ms: Date.now() - started,
    status,
    error: err ? (err instanceof Error ? err.message : String(err)).slice(0, 2000) : null,
  });
}
