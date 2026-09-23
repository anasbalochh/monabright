# Anthropic spend

What Monabright has cost, read from `agent_runs`. Every model call this product
makes writes a row there — messages, tokens, model, latency, price — before the
request leaves the server. There is one chokepoint (`runAgent`) and no path
around it, so this is the complete record rather than a sample.

Last read: **14 September 2026**.

## Total

| | |
| --- | --- |
| Total | **$4.18** |
| Models | $4.14 |
| Voice minutes | $0.04 |
| API calls | 209 |
| Conversations | 35 |
| Period | 11–13 Sep 2026 |

About **$0.29** for a complete Coach interview.

## Day by day

| Day | Calls | Convos | Input | Cache reads | Output | Cost |
| --- | --: | --: | --: | --: | --: | --: |
| Wed 09 Sep | 0 | 0 | 0 | 0 | 0 | $0.00 |
| Thu 10 Sep | 0 | 0 | 0 | 0 | 0 | $0.00 |
| Fri 11 Sep | 130 | 15 | 493,158 | 764,090 | 105,491 | $3.81 |
| Sat 12 Sep | 0 | 0 | 0 | 0 | 0 | $0.00 |
| Sun 13 Sep | 79 | 20 | 235,789 | 94,676 | 6,501 | $0.37 |
| Mon 14 Sep | 0 | 0 | 0 | 0 | 0 | $0.00 |
| **Total** | **209** | **35** | **728,947** | **858,766** | **111,992** | **$4.18** |

The second day cost a tenth of the first while doing more conversations. Output
fell from 105,491 tokens to 6,501 — Sage had been writing paragraph-long turns
and re-calling her own tools within a single turn (`complete_diagnosis` five
times, `update_diagnosis` eleven). Fixing that cut the bill and the latency
together: a turn went from 12.9s to 2.6s.

## By model

| Model | Calls | Output | Cost | Role |
| --- | --: | --: | --: | --- |
| `claude-opus-5` | 59 | 60,683 | $3.24 | deciding what to build |
| `claude-haiku-4-5` | 141 | 51,211 | $0.90 | the conversation |
| `vapi-web` | 5 | — | $0.04 | voice minutes, not a model |

Sonnet has zero calls: the Builder never ran live, because no test conversation
reached the build step.

## What this does not cover

Anything else using the same API key — other applications, agents built
elsewhere, scripts. Those leave no trace here and are invisible from inside the
product.

Against an observed Anthropic bill of roughly $485, this product accounts for
$4.18 — under 1%.

## What the rest of the bill is

The unexplained requests carry a signature, and every part of it rules this
product out.

| | This product | The unexplained requests |
| --- | --- | --- |
| Model | Opus 5, Haiku 4.5 | `claude-fable-5-1` |
| Cache read per request | 4,109 average | 700,000 – 850,000 |
| Largest single call ever | 91,294 | — |
| Fable calls | 0 of 209 | all of them |
| Active | 11 and 13 Sep | 12 and 13 Sep, near zero before |

**Fable has never been called here.** Zero of 209 calls, and the string `fable`
does not appear anywhere in the source. Every model name lives in
`packages/agents/src/models.ts` and routes to Opus 5, Sonnet 5 or Haiku 4.5 —
nothing else is reachable. Sonnet's count is zero because the Builder never ran
live.

**The context size is the clearest signal.** One of those requests re-reads more
context than this product used in four days combined: our total across all 209
calls was 858,766 cache-read tokens, against 700,000–850,000 on a single one of
theirs. Our largest call in the entire history was 91,294, roughly a tenth of
one of them.

A context that size re-read on every request is the signature of a long-running
agent session — a coding assistant holding a large codebase, or an agent with a
very large system prompt and a long conversation. Each turn re-sends everything
before it, so the cache reads are enormous and cost accumulates quickly even
though cached tokens are individually cheap.

A Coach conversation is a few thousand tokens of prompt plus a short transcript.
A voice turn is smaller still. This product cannot produce that shape.

## Caps

- `DAILY_USD_CAP` — across every conversation. The one that guards the balance.
- `ORG_DAILY_USD_CAP` — per client account, so one tenant cannot spend it all.

Both are checked before each call, not read off a dashboard afterwards, and
voice minutes count against the same figures as tokens.

Recorded honestly: until 14 September only the per-account cap existed and it
never fired once. Each anonymous session mints a fresh `org_id`, so a per-account
total restarted at zero on every conversation — the most any single one reached
was $1.63 against a $2 limit. `DAILY_USD_CAP` and `spend_since_all()` closed
that; see `20260914000009_deployment_spend_cap.sql`.

## Regenerating this

```sql
-- Totals
select round(sum(cost_usd), 4) as total_usd,
       count(*) as calls,
       count(distinct org_id) as conversations
from agent_runs;

-- Day by day
select (created_at at time zone 'UTC')::date as day,
       count(*) as calls,
       sum(output_tokens) as output_tokens,
       round(sum(cost_usd), 4) as usd
from agent_runs
group by 1 order by 1;

-- By model
select model, count(*) as calls, round(sum(cost_usd), 4) as usd
from agent_runs group by model order by usd desc;
```
