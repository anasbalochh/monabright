# The Coach eval

Five frozen personas, each run through a whole conversation, graded against
what ended up in the Diagnosis.

## What it is for

Deciding whether a cost lever kept quality or cost it. Measured baseline before
the caching and output fixes was **$1.43 per conversation**; the open question
is whether the conversational turns can move from Opus to Sonnet without losing
facts. That is a tradeoff, and a tradeoff without a measurement is a guess.

## Why it is shaped this way

**No judge model.** The Diagnosis is structured data, so grading is a
comparison, not an opinion. A model-graded rubric would add its own bill and
its own noise.

**Haiku plays the caller.** A keyword-matching script cannot answer a real
conversation - it repeats itself, the Coach correctly notices and starts
working around it, and the run ends up measuring the harness. Haiku answering
from a fixed fact sheet costs a fraction of the Coach's own turns.

**Five cases, not fifty.** Each case is a whole conversation, so cases are
expensive. Five is enough for a first keep/revert signal on one lever. It is
not enough for a production cutover - that bar is nearer fifty, with repeat
trials. Say which one you are reporting.

## The personas

| id | What it is there to catch |
|---|---|
| `solo-iul` | The ordinary case, everything freely given |
| `team-leader-llc` | Registered entity, real downline, higher sending tier |
| `vague-answers` | **Anti-guessing.** Caller is unsure about several things; nothing they did not say may come back marked `high` |
| `units-trap` | The 258 regression - volume given in a unit the question did not ask for |
| `verbatim-name` | Carrier registration - an odd legal name that must survive character for character |

## Running it

The server must be up in live mode, and `ORG_DAILY_USD_CAP` applies - a run
that hits the cap ends those cases with an error rather than overspending.

```bash
npm run eval                          # all five, one trial
node evals/run.mjs --only vague-answers
node evals/run.mjs --trials 3 --label sonnet-converse
```

Results are written to `evals/result-<label>-<timestamp>.json`. Exit code is
non-zero when any check failed, so it can gate a change.

## Reading the result

Pass rate and cost per conversation are read **together**. A lever that saves
money and drops a check is not an optimisation - revert it. Cost comes from
`agent_runs`, which is the only place cache reads and writes are priced
correctly:

```sql
select round(sum(cost_usd), 4) as usd, count(*) as calls from agent_runs
where created_at > now() - interval '1 hour';
```
