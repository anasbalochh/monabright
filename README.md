# Monabright AI — Agentic CRM

A business owner has one conversation with the Coach and comes out with a working
CRM. No manual configuration by us or by them.

Phase one: life insurance agents under an IMO (WFG first).
Built from scratch — not GoHighLevel, not an extension of the Sage prototype.

**Read [`Monabright-Project-Guide.docx`](./Monabright-Project-Guide.docx) first.**
It explains the whole project in plain English, including every problem we found
and the answer to each.

---

## The rule everything follows

**The AI decides. Code does the work.**

The Coach writes only to a structured Diagnosis. The Builder emits only a *build
plan* — an ordered list of typed actions from a fixed catalog — which is
schema-validated, shown to the owner in plain English, then applied by
deterministic, idempotent code. Neither agent touches the database or an
external API.

The same split repeats twice more:

- **Dashboard** — code computes every number, the model writes the sentence.
- **Extraction** — code reads from a stored page map, the model repairs the map
  when it breaks, code verifies the repair before trusting it.

Everywhere the answer must be correct, code owns it. Everywhere the input is
messy or the output is language, the model owns it.

---

## Layout

```
packages/
  shared      Contracts. Diagnosis, BuildAction, sending limits, insight maths.
  db          Migrations, RLS policies, the org-scoped client.
  blocks      The build action catalog and the executor.
  messaging   The only code allowed to reach a carrier.
  agents      Run loop, model router, Coach, Builder.
  web         The Coach surface. Talk, Diagnosis, plan approval, build.
supabase/
  tests/      pgTAP. The tenant isolation suite.
tests/        Unit tests for the logic that needs no database.
```

## Getting started

```bash
npm install                    # one npm workspace, installs every package
cp .env.example .env.local     # fill in, never commit
npm test                       # unit, surface and voice suites, no database
npm run lint                   # the boundary rules below
```

Then the Coach surface:

```bash
npm run web                    # http://localhost:5173
```

One process serves both the API and the app, so there is one command and one
port on every platform.

**It runs with no keys at all.** With `ANTHROPIC_API_KEY` and the Supabase
variables set it runs the real Coach. Without them it starts in demo mode: the
conversation is a scripted interview, and everything after the conversation is
the production path — the same `Diagnosis` schema, the same action catalog, the
same dependency ordering, the same sending ceiling. The screen says which mode
it is in, in the header and on the landing page.

Demo mode exists so the surface can be shown, and worked on, without a database
or a bill. It is not a mock: a plan that would exceed a sole proprietor's daily
segment cap is refused there exactly as it would be in production.

With a Supabase project:

```bash
npx supabase db push           # apply supabase/migrations
npx supabase test db           # tenant isolation suite
```

---

## Rules that do not bend

1. **`org_id` + RLS on every tenant table**, from the first migration, every
   policy column indexed. `supabase/tests/isolation.test.sql` walks the catalog
   and proves org A cannot read, update or delete an org B row — so a table
   added next month is covered without anyone remembering.
2. **The service role key is never exported.** Request-path access uses the
   caller's own JWT and RLS applies. Worker access goes through `withOrg()`,
   which hands out an `OrgDb` that applies `org_id` to every read, write and
   rpc — there is no method that builds an unscoped query, so the scoping
   cannot be forgotten at a call site.

   The honest limit, because it is worth knowing: `service_role` holds
   `BYPASSRLS`, so on the worker path the policies do **not** run and that
   scoping is the guard, not a second one behind RLS. Real defence in depth
   means the worker holding an org-scoped JWT instead of the service key.
3. **Only `packages/messaging` may send.** Enforced by eslint, not convention.
   Every send checks campaign approval, consent, STOP, quiet hours, and the
   carrier rate limit. A failed check is a recorded, visible refusal — never a
   silent drop.
4. **Only `packages/agents` may call the model API.** Every call becomes a
   durable `agent_runs` row: messages, tool calls, tokens, cost, latency.
5. **Nothing imports `modules/`.** Vertical modules register with the core
   through a declared interface.
6. **No model does arithmetic on an agent's business.** Signals are computed in
   `packages/shared/src/insight.ts` and unit tested.

---

## Two seams, so the hard work can land later

The messaging seam is real code with a working implementation behind it. The
life module is the shape Block 2 lands into — `packages/modules/life` does not
exist yet, and saying so is cheaper than someone discovering it.

```ts
// packages/messaging
interface MessageProvider { send(msg), campaignStatus(orgId) }
  LogProvider      Records as "simulated". Every consent check still runs for
                   real, and sends correctly refuse until a campaign exists.
  TwilioProvider   Same interface, built. Chosen when TWILIO_* is set.
                   No request in it has yet reached Twilio.

// packages/modules/life  (Block 2)
interface DataSource { latestSnapshot(orgId), history(orgId, range) }
  ManualSource     Agent enters their own numbers. The dashboard is the
                   finished dashboard reading a real snapshot store.
  WfgSource        Playwright + page maps writing the same Snapshot.
```

---

## The constraint that shapes the product

Most WFG agents are **sole proprietors**, and that A2P brand tier is capped at
roughly 3,000 message segments a day, 1 per second, 1,000/day to T-Mobile.

This is enforced in code, not documentation:

- The Coach establishes `entityType` early and verbatim.
- `sequence.create` refuses to provision a sequence that would exceed the
  ceiling, with a message explaining what to change.
- `sendSms()` paces against the per-second and daily caps.

Building a system that quietly cannot send what it promised is worse than
building a smaller one.

## The Coach surface

A landing page and then three screens, in the order that is the promise in
section 3 of the guide.

1. **Talk.** The conversation, with the Diagnosis filling in beside it as it
   goes — one row per field, with a dot showing whether the owner said it or
   the Coach inferred it. The prototype had no such view, and it is the
   cheapest way for an owner to see they are being understood correctly.
2. **Summary.** The Diagnosis in plain English, every field editable, anything
   inferred highlighted. What the owner submits is parsed by the real schema,
   so a correction that breaks the contract is an error on screen rather than
   a CRM built on a guess.
3. **Build.** The plan, in the order it will run, each line written by that
   action's own `preview()`. Approve, and it applies.

The browser never reaches a model, a carrier or a database. Server routes are
the only callers, so live mode still records every model call as an
`agent_runs` row whether the conversation began on the phone or on this page.

Session state lives in memory for now, in one file
(`packages/web/server/sessions.ts`), with a column already waiting for each
field in `0001_init.sql`.

## The problem decides the build

The promise is that the Coach works out what is actually going wrong and the
Builder builds the answer to *that*. For most of this project's life the two
halves were related only by the model being sensible — the diagnosis was free
text, so an agent whose problem was that no leads ever reached them could be
handed a follow-up sequence, and nothing would notice.

So the diagnosis is now a vocabulary code reads (`PainArea`), and every entry
has exactly one answer (`REMEDIES`, in `@monabright/shared`):

| The problem | What gets built |
| --- | --- |
| `lead_followup` — leads go quiet and nothing follows up | a follow-up sequence |
| `lead_capture` — no reliable way for a lead to reach you | a hosted form with consent |
| `organisation` — leads live in a spreadsheet or your head | a pipeline with your stages |
| `consent_compliance` — texting without consent on record | consent capture, Privacy Policy, Terms |
| `visibility` — no view of where you stand | the back-office dashboard, against your own targets |
| `team_tracking` — contract levels and CE tracked by memory | a team roster: contract level, override, licensing, CE, chargeback exposure |
| `client_data` — back-office numbers re-keyed by hand | fields that hold them |

Two things enforce it. The Coach's judgement pass writes the diagnosis and the
build request **in the same call**, and `submit_judgement` refuses a judgement
where a problem at severity 3 or higher has nothing requested that answers it —
so the model fixes it inside that run rather than the owner meeting a plan that
misses the point. And the Summary screen shows both halves side by side, from
the same Diagnosis, so a gap is visible rather than implied.

Adding a new kind of problem means adding the build that answers it, in the same
commit — a test walks `PainArea` and fails otherwise.

## What the Builder can actually provision

Ten actions, and the catalog is the Builder's entire vocabulary — it composes
them and never generates configuration freely.

| Action | What it sets up |
| --- | --- |
| `pipeline.create` | a pipeline with the owner's own stages |
| `field.define` | custom fields on the contact record |
| `consent.enable` | consent capture, Privacy Policy and Terms |
| `form.create` | the hosted lead capture form |
| `sequence.create` | automated follow-up, by text **or email**, including the nudge to the owner |
| `notify.enable` | alerts to the owner's own phone, so a pattern can end where a human takes over |
| `a2p.register` | the carrier registration, without which nothing can send |
| `trigger.create` | a date on the record starting a follow-up on its own |
| `team.enable` | the downline roster |
| `dashboard.create` | the back-office dashboard and the owner's targets |

**The downline roster** holds the four facts a team leader is paid to know:
contract level and the override it implies, states licensed, CE status with its
due date, and chargeback exposure still inside the window. `ce_status` is never
written by the application — a database trigger computes it from the due date,
because a status typed by hand is wrong the month after it is typed.

Contract level is stored as the IMO writes it ("85", "SMD", "Exec Vice
Chairman") and is never normalised into a scale of ours. That would be inventing
a fact about someone's pay.

**The dashboard** is a saved question, not a page: which signals to compute and
where the numbers come from. `packages/shared/src/insight.ts` does the
arithmetic and is unit tested; the model only writes the sentence over the top.
The source defaults to `manual` — WFG has no public API, and a dashboard the
agent fills in themselves says something true on day one, where one waiting on a
scraper says nothing. Switching it to `wfg` later changes where snapshots come
from and nothing else.

Targets are written with the dashboard, and only targets the owner stated out
loud. `origin` is always `agent`, never `imo`, because we have read nothing from
an IMO.

**Email follow-up** runs through `sendEmail`, a separate chokepoint from
`sendSms`, because the rules genuinely differ: no A2P campaign check (10DLC is
a carrier registration for texts), no segment cap or per-second pacing (both are
SMS billing concepts), and no quiet hours (an email at 10pm sits in an inbox; a
text wakes someone up). What does carry over is consent recorded for the email
channel specifically, STOP, and the idempotency key.

## What a build publishes

Three public pages on one key, so registration has one base URL to give the
carrier:

| Path | What it is |
| --- | --- |
| `/f/:key` | the lead capture form, consent boxes unticked and optional |
| `/f/:key/privacy` | the Privacy Policy, generated from the approved Diagnosis |
| `/f/:key/terms` | the Terms of Service for the messaging programme |

Every fact on the two policy pages comes from what the owner confirmed — their
legal name, their own email and phone, the consent wording they approved.
Nothing on them is model-written, because a policy page is a legal
representation about a real business. Both are checked against the same clause
list `consent.enable` gates on (`REQUIRED_SMS_CLAUSES` in `@monabright/shared`),
so the box, the policy and the terms cannot drift apart — which is exactly what
the carrier reviewing the campaign is looking for.

## Three ways to answer Sage, one Coach behind them

Typing, the browser's own voice, and a real call in the page. They are modes of
one screen, not three products: the transcript that gets rendered is always the
server's, and every spoken turn runs the same `runCoachTurn` with the same
prompt, tools and `DiagnosisDraft` as a typed one.

| Mode | What it costs | What it needs | What it is good for |
| --- | --- | --- | --- |
| Typing | nothing | nothing | always there, and the fallback from both others |
| Browser voice | nothing | Chrome or Edge to hear | free, instant, the machine's own voice |
| Vapi in the browser | by the minute | `VAPI_PUBLIC_KEY`, `PUBLIC_BASE_URL` | real STT and TTS, and barge-in |

### Turning on the browser call

1. **Vapi dashboard → API Keys.** Copy the **public** key into `VAPI_PUBLIC_KEY`.
   The private `VAPI_API_KEY` is for the phone channel and stays server-side;
   nothing in the browser path reads it.
2. **Vapi dashboard → Providers.** Put your Deepgram and ElevenLabs keys there.
   They never enter this repo — the assistant names the providers, Vapi holds
   the credentials.
3. **Make this server reachable.** Vapi calls back into
   `/api/voice/s/<token>/chat/completions` from the internet, so
   `PUBLIC_BASE_URL` must not be `localhost`. In development that means a
   tunnel; in production it is the deployed URL.
4. **Set the budget.** `VAPI_USD_PER_MINUTE` should match your own Vapi
   invoice, and `VAPI_MAX_CALL_SECONDS` caps a single call. Minutes are billed
   into the same `ORG_DAILY_USD_CAP` as model tokens.
5. `npm run dev`, then **Talk to Sage**. The page picks Vapi when it is
   configured and the browser's own voice when it is not.

### Why it is built this way

Vapi runs the audio and nothing else. The assistant it runs is sent inline from
`packages/web/server/voice-web.ts`, so the voice agent is defined in this repo
and moves with a deploy rather than being edited in someone's dashboard — and
because that object is handed to a browser, it carries **no secret**. A turn is
authorised instead by a 192-bit token in the custom-LLM URL, minted per session,
expiring in thirty minutes, and dying with the call. It can do exactly one
thing: run turns on the one conversation it was issued for.

Cost is controlled in four places rather than trusted to a dashboard: the call
is refused before it connects if the day's cap is already spent, the assistant
carries its own hard duration limit, a finished call writes an `agent_runs` row
so voice and tokens share one budget, and the meter runs on screen while the
owner is talking.

The one honest tradeoff: a Coach turn is a tool loop, so Vapi waits seconds for
each answer. The reply streams and a short backchannel goes out if the turn runs
long, which covers the gap — but token-by-token streaming would mean
restructuring `runAgent`, and doing that for voice alone would split the brain
this design exists to keep whole.

## Carrier registration

Before a US carrier will carry application-to-person texts, the business has
to be registered — a **brand**, which is the legal entity, and a **campaign**,
which is the messaging programme under it. Review takes one to three weeks and
comes back approved or rejected with a reason.

Until `a2p.register` existed this product could provision follow-up it could
never deliver. `orgs.campaign_status` was `none` on every row and nothing in
the build could change it, so every message would have been refused at the
gate — correctly, and invisibly, because the sequences all looked built.

**The legal details are not action arguments.** A registrar matches a legal
name against tax records character for character, so a model that could retype
one is a model that could fail a registration by tidying a suffix. Code copies
them from the approved Diagnosis onto the org (`syncLiveOrg`), and the action
reads them there. What the Builder does supply is the two fields that are
genuinely judgement — what the programme is, and how someone comes to be on the
list — and a carrier reviewer reads both.

**The samples come from the sequences that were built.** A reviewer compares
them against real traffic, and messages written for the registrar read like
messages written for the registrar.

**Everything that would fail is found before it is sent.** `registrationGaps()`
returns the whole list, not the first problem, split into what the owner has to
supply and what has to be built first — because each round trip through carrier
review is days, and an owner told one thing at a time loses weeks one at a
time. The gaps are sentences, not field names: "a carrier opens your website
before approving anything, and a lead capture form is not a substitute" is
something an owner can act on this afternoon.

Two rules the checker encodes that are easy to get wrong:

- **A sole proprietor needs no EIN.** That is the Sole Proprietor brand, and it
  is the whole reason this product is built around a ~3,000 segment daily
  ceiling. Demanding one would block most of the people it is for. An LLC,
  corporation or partnership does need one.
- **The clause list is the same one everywhere.** `REQUIRED_SMS_CLAUSES` gates
  `consent.enable`, the generated policy pages, and this — so the opt-in box,
  the Privacy Policy, the Terms and the campaign cannot drift apart, which is
  exactly what a reviewer checks.

**What the owner claimed and what was granted are two different values.**
`orgs.brand_tier` holds the tier implied by the entity type they stated; it is
what sizes sequences before there is a registration, and it is a guess.
`a2p_registrations.assigned_tier` is what the registrar actually gave, and it
replaces the claim on approval. If the granted tier is lower, sequences built
earlier may now exceed it — a thing to tell the owner, not to paper over.

**`sendSms` reads the org, not the registrar.** Asking a carrier per message
would be an API call per message and would turn a registrar outage into a
sending outage. A decision is fetched when a registration is submitted or
refreshed, written to the org by `submitRegistration()`, and read from there.
An approval that updated only the registration row would leave a registered
client still unable to text.

`LogProvider` acts as a simulated registrar rather than letting development set
a status by hand, so the way a sendable org comes about in dev is the same
sequence of steps it is in production — build, submit, decision written back,
send. `CAMPAIGN_STATUS` chooses what the simulated registrar answers. What it
cannot simulate is the wait.

**A link a reviewer cannot open is the same to them as no link**, so the gap
check refuses localhost, bare IPs, private ranges and hostnames with no dot.
This one is worth stating because the obvious implementation walks straight
into it: a build assembles a policy URL out of a base and a slug, in
development that base is `localhost`, and the submission goes out carrying a
dead link that comes back refused three weeks later.

Two things still outstanding, and both matter before a real submission:

- **The policy URL is the intended shape, not a verified address.** The public
  pages are served today from session state keyed by a value of its own rather
  than from `forms.slug`, so the URL `a2p.register` composes is right in form
  and unproven in fact. The reachability check catches the localhost case;
  somebody should still open both links before anything is submitted.
- **`TwilioProvider` is built but unproven.** Every request shape is tested
  against a stubbed fetch; none has reached Twilio. The TrustHub customer
  profile is deliberately not automated — see The carrier, below.

## The carrier

`messageProvider()` picks one, in one place. Twilio when `TWILIO_ACCOUNT_SID`
and `TWILIO_AUTH_TOKEN` are set, the log provider when they are not — chosen on
configuration rather than defaulted to, because a deployment that looks live
and refuses every message is the worse failure.

Nothing above the provider knows which it got. The consent, STOP, quiet-hours
and cap checks in `sendSms` run identically against either, which is why the
log provider is not a mock.

`TwilioProvider` talks to the REST API with `fetch` rather than the SDK. The
surface is four calls, the SDK is a large dependency, and the eslint rule that
bans importing `twilio` outside this package stays meaningful either way.

**Identifiers are per client, never per deployment.** Every client here is
their own legal entity: one agent, one brand, one campaign, one Messaging
Service with its own numbers. A shared `TWILIO_MESSAGING_SERVICE_SID` would put
the wrong sender on a recipient's phone and describe the wrong programme to the
carrier that approved it, so the SIDs live on the registration row and are
looked up per org.

**A status nobody recognised is not permission to send.** An unfamiliar Twilio
campaign state reads as `pending`, never `approved`. That default is the one
that has to fail closed, and there is a test holding it there.

**Twilio's error code survives.** 21610 is "recipient has opted out"; 63024 is
"invalid message body". The code identifies the problem in a way the HTTP
status never does, and the step name travels with it too, because registration
is several calls and "request failed" leaves whoever is reading to guess which.

### What is proven, and what is not

Every request shape is covered by tests that stub `fetch` — URL, auth header,
encoding, and what happens to each kind of failure. That catches the things
that go wrong silently: a repeated parameter sent as a single field so a
campaign is reviewed on one sample instead of five, a sole proprietor
registered as a standard brand, an error whose code was thrown away.

**No request in it has ever reached Twilio.** There is no account wired up.
The send path is a well-worn endpoint and is very likely right; the A2P
registration flow is intricate and should be treated as a first draft until
someone runs it with real credentials.

### What it deliberately does not do

It does not create the TrustHub customer profile. That is business identity
verification — documents uploaded, an address confirmed, a person attested to —
and it is not something to drive blind against somebody's real business.
`submitRegistration` refuses clearly when there is no verified profile rather
than submitting a brand that will be rejected, and a rejection is a carrier
review cycle the client pays for.

So the first client's path is: create the customer profile in the Twilio
console, store its SID on the registration, and run the submission. The brand
and campaign are automated from there, and the brand is reusable — if a
campaign fails to attach, the error says the brand already exists so nobody
creates a second one.

## Deploying

One repository, one deployment: a static client and a single serverless
function that is the whole API. `api/[...path].ts` translates a request into
the same `handle()` the local server has always called, so what runs in
production is the code the tests ran against rather than a second copy of it.

```bash
npm run verify:vercel   # does the function bundle? (2 seconds, no deploy)
vercel --prod
```

`verify:vercel` exists because the workspace packages export raw TypeScript —
`"main": "./src/index.ts"` — and their relative imports are written the way
Node wants them, `./routes.js` pointing at a file called `routes.ts`. Both are
fine for the bundler and neither is fine for plain Node, so "it runs locally
with tsx" proves nothing about the build. This asks the question in two
seconds instead of in a failed deploy.

### When a deployment does not work

```
https://<your-app>/api/ready
```

`/api/health` reports whether the environment variables are present.
`/api/ready` **uses** them: it asks the database for something trivial and the
model provider for its list of models — free, no tokens — and keeps whatever
each one said. A key that is present and wrong looks exactly like a key that is
right until something tries it, and the thing that tries it first should not be
a customer clicking Start.

```json
{ "ok": false,
  "missingEnv": [],
  "database": { "ok": true,  "detail": "reachable, 64 orgs" },
  "model":    { "ok": false, "detail": "401 ... API key is invalid." } }
```

If that all looks right and something still fails, the question is whether the
problem is in the code or in the deployment. `npm run try:bundle` answers it:
it bundles the function exactly as the platform does and serves it on
localhost with the local environment. Bundling is not running — a CommonJS
dependency pulled into an ES module bundle compiles perfectly and then throws
on the first request — so this is how that failure is made readable instead of
arriving as a 500.

### Two project settings that decide whether any of this runs

**Root Directory must be the repository root.** Vercel's own detection looks
at a monorepo, finds the Vite app in `packages/web` and offers to set the root
there — and then `api/` and `vercel.json`, which live one level up, are both
outside the project and neither is read. The symptom is the worst kind: the
app loads perfectly and every `/api/` call returns 404, with nothing in the
build log saying why.

**Framework Preset: Other.** A preset overrides the build and output settings
in `vercel.json`.

If /api/ is 404 on a deployment, those two are the first thing to check, then
the build log — it names the Serverless Functions it created, and if that
section is missing or empty, nothing else in this file matters yet.

### What it needs in the environment

| | Why |
| --- | --- |
| `ANTHROPIC_API_KEY` | the Coach and the Builder |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | the database. Server-side only — never expose the service key to the browser |
| `SUPABASE_ANON_KEY` | the request path, where RLS applies |
| `INTERNAL_SECRET` | the by-hand door to the scheduled jobs |
| `CRON_SECRET` | the platform attaches this to its own scheduled calls |
| `PUBLIC_BASE_URL` | form links, the policy URLs a carrier opens, voice callbacks |
| `DAILY_USD_CAP`, `ORG_DAILY_USD_CAP`, `RUN_USD_CAP` | model spend, checked after every call |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | optional. Without them nothing reaches a carrier and every message records as simulated |
| `VAPI_*` | optional, for browser and phone voice |

`PUBLIC_BASE_URL` is the one that is easy to leave wrong. A hosted form whose
link says `localhost` captures nothing, and a carrier reviewing the campaign
opens the Privacy Policy from that same URL.

### Conversations outlive the process

A Coach session used to live in a Map inside the server. That is correct for
one long-running process and fatal on a serverless host: each request may land
on a fresh instance, so the session created by `POST /api/sessions` is not
there when the next turn arrives — and the owner is told "that conversation has
expired" while answering question four, with nothing wrong and nothing logged.

So a session is a row in `coach_sessions`: the history, the diagnosis draft
being assembled, the plan, the board, written as one document because it is
read and written as one. The Map is still there as a per-instance cache in
front of it, and `handle()` writes the session back once per request, so the
routes go on mutating the object in front of them and none of them has to
remember to save.

Demo mode and the test suite keep the old behaviour exactly — no database is
configured, so nothing is written and the cache is the whole store. That is
not a concession to tests: demo mode has no database by design.

Two things to know about it. Writes are last-one-wins, which is right for a
conversation that is one person answering questions and would not be for
something two people edit at once. And the voice channel's own lookups — the
Vapi call-id map and the browser grant table — are still per-instance, so
voice needs the same treatment before it runs on a serverless host. It is not
on that path today; there are no Vapi credentials.

### The three clocks

`supabase/schedule.sql` schedules them, from pg_cron in the database rather
than from the host. They are separate because they ask different questions,
and merging them would make one of the three wrong.

| Job | Runs | Asks |
| --- | --- | --- |
| `/api/internal/cron/sequences` | every minute | which enrolments are owed their next step |
| `/api/internal/cron/appointments` | every 5 minutes | is it two hours before somebody's meeting |
| `/api/internal/cron/triggers` | hourly | has anyone's date come round |

Each runs **every org** from one call, because a hosted scheduler fires a URL
and cannot pass an argument — otherwise a deployment with forty clients would
need forty cron entries and a fortieth added by hand every time somebody signs
up. One org failing is caught, counted and named rather than stopping the
rest, and a run stops itself at 45 seconds and reports how many orgs it did
not reach: being killed by the platform mid-write leaves no record of how far
it got.

They are GET requests because that is what Vercel Cron sends. A GET that texts
every contact in every org is behind a secret for exactly that reason — the
Bearer token from `CRON_SECRET`, or `x-internal-secret` so the same URL can be
poked by hand with curl. **With neither configured they refuse**, rather than
being open.

> **Why not the host's own scheduler.** Vercel's Hobby plan allows two cron
> jobs and runs each at most once a day, and it refuses the deploy outright
> rather than degrading — so `vercel.json` carries no `crons` block. That
> limit is not something to work around: once a day makes the sequence runner
> pointless, since a follow-up owed at 09:01 would go out the next morning.
>
> pg_cron is already in the database, has no such limit, and costs nothing. It
> needs the app's URL and the same `INTERNAL_SECRET` the app holds, both put
> in the Supabase vault — `supabase/schedule.sql` has the statements and the
> queries for checking that the jobs are not quietly failing.
>
> On Pro, moving the schedule back into `vercel.json` is three lines; the
> endpoints are the same either way.

The `POST /api/internal/{run-sequences,sweep-triggers,sweep-appointments}`
endpoints are still there and still take an `orgId`. Those are for running one
tenant's work by hand — while debugging, or after fixing something for one
client — which is a different job from a schedule.

### What deploying does not fix

Nothing reaches a real phone until a client's A2P 10DLC brand and campaign are
approved and `TWILIO_*` is set. Until then every message records as
`simulated`, and `sendSms` refuses anything for an org whose campaign is not
approved — which is the product working, not a configuration error.

## What wakes the workers up

Three schedules, and they are separate because they want different clocks.

| | Runs | Asks |
| --- | --- | --- |
| `sequence-tick` | every minute | which enrolments are owed their next step |
| `appointment-sweep` | every few minutes | is it two hours before somebody's meeting |
| `trigger-sweep` | hourly | whether anyone's date came round |

On Vercel these are the `/api/internal/cron/*` endpoints in the Deploying
section above, which run every org from one call. Through Supabase they are
edge functions that poke the same app per org.

Both are edge functions that poke the Node app, never workers themselves. The
reason is the same one that shapes everything else here: `sendSms` is the
single chokepoint every message passes through, and reimplementing consent,
STOP, quiet hours and the carrier caps in a second runtime would mean two
places to get A2P compliance right and only one of them would stay right.

Hourly rather than daily for the sweep, because the day does not turn over at
the same moment for everybody — each trigger carries its own business
timezone, so midnight arrives at twenty-odd different UTC hours. And a trigger
firing at midnight local needs no special handling: the first message meets
quiet hours, is refused, and the runner brings it back round until 8am.

`supabase/schedule.sql` has the pg_cron statements. It is deliberately **not**
a migration — it carries a project URL and a key reference, and a migration
holding those gets applied to the wrong environment by the next `db push`.
Run it by hand, once, per environment.

**It will do nothing until the app is reachable from the internet.** The
functions run in Supabase's cloud and call back into the app; an `APP_URL` of
`http://localhost:5173` resolves, inside the function's own container, to the
function itself. So: deploy the app, set `APP_URL` and `INTERNAL_SECRET` as
function secrets, then schedule. Scheduling before that produces a job that
runs and fails every tick forever, which is worse than no job because it looks
like coverage.

## What can start a follow-up

Until recently there was one answer: somebody enrolled a contact. That left
every pattern in the build library which begins on its own with nowhere to go.

`trigger.create` adds the half of that which needs only data and a clock. A
date on the contact's record comes round — a renewal, a licensing deadline
ninety days out, a birthday — and a sequence starts. Two kinds, and `birthday`
is separate from `date_field` rather than a flag on it because the matching
rule genuinely differs: a birthday ignores the year. The library already paid
for that distinction, and collapsing them is how the bug comes back.

**What makes it safe to run every hour** is `trigger_fires`, unique on
(trigger, contact, occurrence). Without it the sweep is wrong in both
directions at once: run hourly it would enrol the same contact twenty-four
times on their birthday, and the obvious guard — the unique
(sequence_id, contact_id) on `enrollments` — is worse than no guard, because
it holds forever. A birthday sequence would fire once in a contact's life and
never again, and the year it stopped would be nobody's bug.

So an occurrence is named: `2027` for a birthday, `2027-03-14` for a dated
one. Firing the same occurrence twice is a lost insert; the same trigger next
year is a different occurrence and fires normally. The claim is written
*before* the enrolment, for the same reason the sender reserves an idempotency
key before dispatch.

A contact already working through that sequence is left alone rather than
reset to step zero — they may be in it from somewhere else, and restarting
them would re-send messages they got last week.

**Which day it is** is the business's, in the org's own timezone, not the
contact's. A birthday would be more correct in the contact's zone; a licensing
deadline is the agent's day, an agent working one zone with contacts across
four could not predict their own automation, and a sweep computing a local
date per contact could not use an index. One business day, stated plainly.

**What it still cannot do** is fire on something *changing*. A stage moving, an
exam result being entered — those need a surface that notices, and there is no
screen in this product yet where a stage changes. Building the table for it now
and leaving it unfired would be worse than not having it.

That takes the build library from seven patterns to **nine of sixteen**.
Birthdays are fully buildable; the annual policy review and the recruit
licensing watch now work except for the parts that need a policy record and a
field-change watch. The seven still out need an event source, a calendar, a
wait-until-condition, or a way to describe a group of contacts — a holiday send
is one date for everybody rather than a date on each person, which is a
different problem from the one this solves.

## The internal text to the owner

Nearly every pattern in the build library ends the same way: the automation
does what it can, and then it tells the agent to pick up the phone. The library
is blunt about the mechanism — never a task, always a text, because agents work
from their phones and a task list does not get done.

Without somewhere for that to land, a no-show recovery is two messages that
stop, with the step that actually recovers the meeting missing and nobody told.

A sequence step carries an `audience`. `contact` is the lead; `owner` is the
agent's own phone, about that lead, with `{first_name}` merged in — the only
merge field there is, because the alert is useless without a name and dangerous
with arbitrary record access. An owner step is always an SMS whatever the
sequence is built on: a nudge that lands in an inbox is a nudge that gets read
tomorrow.

`notifyOwner()` is a third chokepoint beside `sendSms` and `sendEmail`, for the
same reason email has its own — the rules genuinely differ when the recipient is
the account holder rather than a consumer.

- **No consent lookup.** Consent rows are per contact, and the owner is not a
  contact. What stands in for it is `notification_settings`: a row exists
  because a build created one from a number the owner confirmed as theirs. No
  settings, no alerts — stricter than a default-on flag, not looser.
- **STOP is still absolute.** `opted_out_at` is deliberately separate from
  `enabled`: a build may set the preference, never clear a withdrawal.
- **The campaign check stays.** This is the tempting one to drop, because an
  unregistered org then cannot alert even its own owner. It stays because an
  alert is ordinary A2P traffic over the same 10DLC number, and sending it
  unregistered gets that number filtered — damaging the client's real campaign
  to protect a convenience.
- **Quiet hours are the owner's own call**, in the owner's timezone rather than
  the contact's, and on until they say otherwise.
- **Segments count**, including inside an email sequence. That case slipped the
  ceiling check entirely before: it ran only when the sequence channel was SMS,
  so an email sequence carrying three nudges measured as zero.

The refusal that needed a new disposition is `notifications_off`. The runner had
two — retry later, or stop the enrollment — and neither fits. The owner having
alerts off is a fact about the *owner*; stopping would cost the *lead* their
remaining follow-up, and retrying would hold the rest of the sequence behind a
preference only a human can change. So there is a third: skip the step, record
the refusal, carry on.

## The two datasets

`packages/knowledge` holds what the Coach knows and what the Builder builds
from. Both arrived as documents; both are parsed, validated and compiled into
typed modules by `scripts/import.mjs`, so a malformed dataset is a build
failure rather than an agent that quietly knows less than it should.

| | Coach | Builder |
| --- | --- | --- |
| Source | WFG Agent Coach Knowledge Base v1.4 | Workflow Build Library v1.0 |
| Entries | 279 Q&A, read off the MyWFG back office | 58: rules, objects, 16 patterns, a scenario matrix, gotchas |
| Reaches the agent by | `knowledge_lookup`, a tool | the prompt, filtered |
| In the prompt | the interview agenda, the routing playbook, a section index | the rules and patterns that apply here |

**The status field is enforcement, not a label.** 192 entries are what the
portal states; 22 are questions the portal cannot answer at all. In a system
prompt those read identically, and a model holding both will answer the second
kind. So the knowledge base is retrieved through code, and the status travels
with the answer: a `pending_interview` entry comes back with no answer and an
instruction to ask it, `verify` and `conflict` carry the caveat the dataset
asks for, `observed` is marked as one team's practice rather than policy, and
a `stated` entry comes back with its source page. Policy outranks practice in
the ranking, because asked about the chargeback window, term overlap put one
team's habits above the rule.

**The guardrails are code too.** What someone earns, commission percentages,
tax and legal opinions, earnings claims, other agencies — these are checked
before anything is retrieved, because each is a real liability and a prompt is
long. A false positive costs one redirect; a false negative is an earnings
claim on the record.

**The interview agenda is the part that decides what she asks.** The 22
questions the portal cannot answer are where their leads really come from,
what a normal week looks like, how many attempts before a lead is dead. They
are in her prompt, and everything else she looks up.

**The build library was written on another CRM.** A third of it is about that
product — stage tags, its reply-detection setting, its Custom Values, its
Find-before-Update quirk. None of that is reachable from this action catalog,
and an instruction the Builder cannot follow is worse than no instruction: it
either ignores it or invents something to satisfy it. So it is filtered out
rather than translated, `PLATFORM_SPECIFIC` records what went and why, and a
test asserts none of that vocabulary reaches the Builder. The entries stay in
the dataset — the accounts already running on that CRM are real.

**Nine of sixteen patterns can be provisioned today.** `PATTERN_SUPPORT`
classifies every one, and the seven that cannot are named with what is missing.
A date arriving can start a follow-up now; what the remaining seven need is
something else — a calendar, a field changing value, a wait-until-condition, or
a way to describe a group of contacts. The Builder is shown the deferred list
too, so it knows a pattern was weighed and ruled out rather than reaching for
it.

Re-import after a new pull:

```bash
npm run import -w @monabright/knowledge
```

## Status

Foundation built: schema, RLS, isolation suite, contracts, catalog, executor,
messaging chokepoint, agent runtime, Coach, Builder, the Coach surface, lead
capture and consent, the generated Privacy Policy and Terms pages, the
problem-to-build linkage, the sequence runner, login and permissions, and both
voice channels. 186 tests across eleven
suites, all passing without a database.

The schema is applied to a live Supabase project, so live mode has somewhere to
write. Both voice channels run on the same brain: Vapi is pointed at this server
as a custom LLM — over the phone with a shared secret, in the browser with a
per-session token — so a spoken turn and a typed turn go through the same
`runCoachTurn` and land as the same `agent_runs` row.

Live mode itself is still unproven end to end — every write it makes is
verified against the real schema, but the model call on that path has not run,
because it needs `ANTHROPIC_API_KEY` and `SUPABASE_SERVICE_ROLE_KEY`.

Next: the CRM surfaces, and the life module — WFG extraction, targets, and the
insight dashboard.
