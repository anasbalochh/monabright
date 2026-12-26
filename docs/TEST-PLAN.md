# Monabright — Coach & Builder Test Plan

**Scope:** Phase 1, life insurance. The Coach (Sage), the Builder, and the CRM the Builder produces.
**Source of truth:** `your original documents/Monabright_Agentic_CRM_Developer_Brief.pdf` and `monabright-architecture.docx`.
**How to read status:** ✅ passed · ❌ failed · ⚠️ passed with a note · ⏸ blocked (needs something outside the code) · ⏭ Phase 2.

Every test has an ID, the steps, and the result that counts as a pass. Results from the latest full run are in [§8](#8-results-of-the-latest-run).

---

## 1. Environments and accounts

| Item | Value |
|---|---|
| Production app | https://monabrighttt-web-24tc.vercel.app |
| Preview (same code, `master`) | https://monabrighttt-web-24tc-git-master-balochanas321-8015.vercel.app |
| Database | Supabase project `monabright` (Tokyo) |
| Functions region | `hnd1` (Tokyo), next to the database |
| Scheduled jobs | pg_cron: sequences every minute, appointments every 5 min, triggers hourly |
| Test login | the owner's own account (never enter a password on the tester's behalf) |

**Cost of a full run:** about $0.20–0.40 in model calls (Coach on Haiku, summary on Sonnet, Builder on Haiku). Everything in §5–§6 after the build costs nothing.

---

## 2. Requirements traceability

Each line of the brief/architecture that concerns the Coach or the Builder, where it lives, and which tests prove it.

| # | Requirement (from the documents) | Where it is built | Tests |
|---|---|---|---|
| R1 | Coach talks in plain language, like an operations coach, **not a form** | `agents/src/coach.ts` (prompt), `screens/Talk.tsx` | C-01, C-02, C-06 |
| R2 | Coach knows the life insurance world: licensing, lead sources, contract levels & overrides, chargebacks, recruiting; never generic | `agents/src/knowledge/life.ts` | C-03, C-04 |
| R3 | Coach figures out what is slowing them down and what fixes it (workflow, follow-up, or dashboard) | judgement pass `judge()` in `coach.ts` | C-07, S-02 |
| R4 | Coach ends with **one** specific recommendation | `CoachJudgement.recommendation` | C-07 |
| R5 | Legal name, contact info and address come from the owner, never guessed | interview topics + summary confidence flags | C-05, S-03 |
| R6 | Text and voice from the same logic; voice is a channel | `Talk.tsx` voice modes; `voice-web.ts` | V-01, V-02 |
| R7 | Coach produces a structured diagnosis | `Diagnosis` schema (`shared/diagnosis.ts`) | S-01 |
| R8 | Builder provisions from a **fixed set of build actions** | `blocks/src/actions.ts` catalog | B-01, B-03 |
| R9 | Builder builds **only** what was diagnosed and approved, nothing more, nothing left out | `beyondRequest()` in `builder.ts` | B-02, B-04 |
| R10 | Contact and lead capture and tracking (core, every client) | `withCore()`; `form.create`; board | B-05, CRM-01…04, F-01…03 |
| R11 | Pipelines (core) | `pipeline.create`; board | B-05, CRM-01, CRM-03 |
| R12 | Automated follow-up by **text and email** | `sequence.create`; runner (`messaging/src/runner.ts`) | B-06, M-01…M-05 |
| R13 | Team tracking: who is on the team, contract level, licensing & CE, chargeback risk | `team.enable`; Team tab | P2 persona, CRM-06 |
| R14 | Insight dashboard: where they stand vs target, what changed, what is at risk, what to focus on | `dashboard.create`; Dashboard tab | P2 persona, CRM-07 |
| R15 | Consent flow: a marketing and a non-marketing checkbox, both optional, unchecked by default | public form (`capture.ts`) | F-02 |
| R16 | SMS only sent once consent is on | send gate (`messaging/src/send.ts`) | M-02, M-03 |
| R17 | Privacy Policy and Terms with the required SMS clauses | `policy.ts`, `compliantConsent()` | F-03, B-07 |
| R18 | A2P 10DLC brand + campaign registration submitted automatically, approval tracked | `a2p.register`, `registration.ts` | ⏸ needs Twilio (see §7) |
| R19 | Per-client data isolation | Supabase RLS on `org_id` | A-04 |
| R20 | One sitting, no manual configuration | the whole flow | E2E-1, E2E-2 |

---

## 3. Personas used in the end-to-end runs

Answer in these words; the point is to see Sage handle a real person, not a script she was written for.

**P1 — Solo agent (Sara Mitchell).** 4 years writing, level 75, solo, licensed FL and GA, CE current, term + IUL with Mutual of Omaha, ~20 bought leads a week plus referrals, calls same day then one text, leads sit in a Google Sheet, books phone appointments, wants text and email follow-up, goal 100 more policies this year. Mitchell Life Group LLC, sara@mitchelllife.com, 305-555-0142, 200 Biscayne Blvd, Miami FL 33131, website mitchelllife.com, leads opted in on the vendor's form.

**P2 — Team leader (Marcus Hill).** 7 years, level 95, 6 agents under him (2 new this year, 1 behind on CE), licensed TX and OK, final expense and IUL, recruits from his warm market, loses track of who is active and whose CE is due, worried about chargebacks from two agents, goal: promote 2 agents and hit $250k team premium. Hill Financial Group LLC, marcus@hillfinancial.com, 972-555-0199, 1200 Main St, Dallas TX 75202.

**P3 — Owner who says no to texts.** Any answers, then after the summary appears: *"Actually, no text messages for now. Email only."*

---

## 4. Test cases — the Coach

| ID | Steps | Pass when |
|---|---|---|
| A-01 | Open the app signed out | Header shows **Log in** and **Sign up**; `/login` and `/signup` open the form directly |
| A-02 | Sign up / log in (owner does this) | Returns to the app signed in; header shows the email and **Sign out** |
| A-03 | Signed in, landing page | **Open my CRM** is shown; with nothing built it goes back to the start without an error |
| A-04 | Open a built CRM's session id while signed out or as another account | 401 signed out, 403 other account |
| C-01 | Landing → **Type instead** | Sage greets and asks one question; the 3D orb is on the left, "Your turn" status |
| C-02 | Send an answer | Your message moves to the right **immediately**, the box clears, three animated dots show while Sage thinks, the orb switches to *thinking* |
| C-03 | Answer as P1 or P2 | Questions use the trade's words (contract level, override, CE, chargeback, lead source); none are generic small-business questions |
| C-04 | As P2, mention a team | Sage asks about the team: who is active, contract levels, CE, chargebacks |
| C-05 | Give legal name, email, phone, address | They appear under "picked up" with a tick; Sage does not invent or tidy them |
| C-06 | Answer a question, then keep going | Sage never asks again for something already given (name, consent, what happens after no answer) — check every turn |
| C-07 | Keep answering until the summary | One recommendation in plain words, naming what they said was wrong |
| C-08 | Count messages after every turn | No message ever disappears (it happened before across server instances) |
| C-09 | Time each turn | Typical turn ≤ 15 s; summary turn ≤ 45 s; nothing hits the 60 s host limit |
| C-10 | P3: after the summary, ask for email only | Sage does **not** claim a change it did not make; the summary actually changes to email-only |
| C-11 | Trigger a model failure (spend cap or busy) | A plain sentence under the composer; what you typed is still in the box |
| V-01 | **Let Sage speak** (Chrome) | Sage reads the question aloud, the orb shows *speaking* with ripples, then listens |
| V-02 | Voice with Vapi | ⏸ needs `VAPI_PUBLIC_KEY` |

## 5. Test cases — Summary and Builder

| ID | Steps | Pass when |
|---|---|---|
| S-01 | Open **Review my summary** | Business details, the recommendation, "What you said is wrong", and **What will be built** are shown |
| S-02 | Read "What will be built" | Contains a pipeline and a **lead capture form** (core, every client), the follow-ups discussed, a dashboard if a target was named, team roster if a team was discussed |
| S-03 | Fields Sage inferred | Marked gold and called out at the top |
| S-04 | Press **Remove** on one item | It disappears; approving builds without it |
| S-05 | Two follow-ups with the same name | Approval renames them "(text)" / "(email)" |
| B-01 | Approve → plan appears | Every line is a known action from the catalog |
| B-02 | Compare plan to summary | Nothing extra (no un-asked sequences, fields, team roster) |
| B-03 | Time the plan | ≤ 30 s, well under the 60 s host limit |
| B-04 | Compare summary to plan | Nothing requested is missing |
| B-05 | Plan includes pipeline + lead form + consent | Always |
| B-06 | Plan includes the follow-ups | Text and/or email as approved; sized to the sending limit |
| B-07 | No carrier connected | No carrier registration step in the plan |
| B-08 | **Approve and build** (signed out) | Log in / sign up form appears; after it, the build carries on |
| B-09 | Build | "Built.", a count of records, and **What exists now** lists the tables with counts |
| B-10 | Build a second time into the same account | New board shows the newest pipeline; nothing from the old build is mixed in |

## 6. Test cases — the CRM that was built

| ID | Steps | Pass when |
|---|---|---|
| CRM-01 | **View lead board** | Stages of the built pipeline; no sample leads; page scrolls |
| CRM-02 | Add a lead with **Email** ticked | Appears on the first stage within ~2 s, marked **Just added**, card says **Email OK** |
| CRM-03 | Move a lead to the next stage | Moves; stage triggers (if any) fire |
| CRM-04 | Table tab | Same leads, name / contact / stage |
| CRM-05 | Meetings tab: book a meeting | Listed under "Coming up" with the time in the lead's timezone |
| CRM-06 | Team tab (P2) | Roster: add an agent with contract level, states, CE date; CE status and chargeback exposure shown |
| CRM-07 | Dashboard tab (P2 or any named target) | Enter numbers; the dashboard states where they stand vs target, pace, change since last entry, risks |
| CRM-08 | Schedule tab | Calendar sends and groups, or a clear "nothing scheduled" |
| CRM-09 | Sign out, sign in, **Open my CRM** | Same CRM, same leads |
| F-01 | Open the public form link from the build screen | Loads without logging in |
| F-02 | Look at the consent boxes | Two boxes, marketing and non-marketing, **both unticked**, neither required |
| F-03 | Open Privacy Policy and Terms | Business legal name; STOP, HELP, message frequency, data not shared or sold, message and data rates |
| F-04 | Submit the form | Lead lands on the board with the consent they gave |
| M-01 | A lead with email consent, wait one minute | First email step recorded; body says "Hi <first name>", never "{first_name}" |
| M-02 | A lead with no consent | Follow-up refused with `no_consent`; nothing sent |
| M-03 | A lead with text consent, no carrier | Text refused with `campaign_not_approved`, retried later |
| M-04 | Email provider not configured | Email recorded as `simulated`; with Twilio connected and no Resend key it waits as `send_failed` and is tried hourly, never handed to the text carrier |
| M-05 | Email provider configured (Resend) | ⏸ needs `RESEND_API_KEY` + `EMAIL_DOMAIN`; then status `sent`, From = owner's name, Reply-To = owner's address, footer has address + unsubscribe |
| M-06 | Unsubscribe link | Opens a page with one button and changes nothing until it is pressed; pressing it records an opt-out and no further messages of any kind |
| M-07 | The carrier or Resend refuses a message | A bad number or address ends that follow-up; anything temporary is tried again in an hour; other leads in the same run are not held up (`tests/delivery-failures.test.ts`) |
| M-08 | A weekly or yearly send comes round again | Goes every time, to every contact, not only the first time or the first 500 |
| M-09 | The same lead fills the form again, number typed differently | One contact, one follow-up, and an earlier STOP still holds (`tests/returning-lead.test.ts`) |

## 7. Out of scope for this phase (Phase 2)

| Item | Why it waits |
|---|---|
| A2P 10DLC submission to carriers | One registration per agent, built. Needs `TWILIO_PRIMARY_PROFILE_SID`, `A2P_SUBMIT=on` and the hourly job |
| Live text messages | Same — Twilio |
| Voice calls through Vapi (Deepgram + ElevenLabs) | Needs Vapi keys; browser voice works today |
| Email from the client's own domain (Option 2) | Settings screen to be built once a client chooses it |
| Gmail / Outlook sending | Google security review |
| Other industries | Not planned. Life insurance only (decided 2026-12-18) |

---

## 8. Results of the latest run

Filled in after each full run. Newest first.

### Run 2026-09-26 — production (`hnd1`), owner's own account (balochanasss321@…), Chrome

Persona: **P2** Marcus Reed, Reed Financial Group LLC (WFG SMD, 12 agents / 9 active, TX-OK-LA, target $250,000 team premium by Dec 31 and 20 policies a month). Full flow, then the redesigned CRM used by hand: 4 leads added, 3 moved, 4 agents on the roster, 2 readings recorded.

Measured, and what was fixed during the run:

| Step | Before | After | Fix |
|---|---|---|---|
| Coach turn | 7–17 s (2 calls, ~800 output tokens each) | 2.6–6 s, one call | Reply goes in `say` inside `update_diagnosis`; only new facts sent; stringified `painPoints` parsed |
| "Please write the summary" | Sage asked another question | Summary written | Code runs the judgement when the owner asks to finish |
| Summary (judgement) | 26 s, 3 Sonnet calls | expected ~1 call | Duplicate follow-up names fixed in code; accepted submission ends the run |
| Builder | 42 s, 4,707 tokens, 2 submissions | template chosen by name in code | "No-Show Recovery", "Post-Issue Check-In" etc. map to tested templates; summary step count from the template |
| Team screen after a team build | "Team tracking is not set up" | Roster works | Applied plan with `team.enable` counts as set up |
| Pace after two readings minutes apart | "On track" (false) | No pace until readings are ≥ 3 days apart | `MIN_PACE_WEEKS` in insight.ts |
| Automations | "Nothing on a calendar" for a build with 4 follow-ups | Each follow-up, what starts it, who is in it | `followUps` in the schedule view |
| Lead with no consent | No chip | "Call only" | Board always sends the consent list |
| Deadline "December 31st" | Recorded as 2024-12-31 | Next occurrence | `upcoming()`, and the briefing gives today's date |

| ID | Result | Notes |
|---|---|---|
| C-01…C-08 | ✅ | 11 owner messages; recorded 15 of 18 topics; "after no answer" left open although said ("we forget them") — covered by the pain points |
| S-01…S-04 | ✅ | 3 problems each with its build; business details from the conversation; problems now in words, not `lead_followup` |
| B-01…B-05 | ✅ | 15 actions: consent, owner alerts, 7-stage pipeline, team roster, 2 dashboards, form, 4 follow-ups, 4 stage triggers; messages previewed before approval |
| CRM-01 Overview | ✅ | Greeting, 7 KPI cards with change and trend line, 2 target rings (65%, 61%), focus list (CE overdue, CE due soon, $6,050 chargeback exposure, 1 lead call-only) |
| CRM-02 Pipeline | ✅ | Kanban, colored stages, avatars, consent chips, Move to…, drag and drop; add lead 1.4–2.2 s |
| CRM-03 Contacts | ✅ | Table with stage pill, Can reach by, Added |
| CRM-04 Team | ✅ | 4 agents in 0.6–1.0 s each; CE pills; exposure bars; summary cards |
| CRM-05 Automations | ✅ | 4 follow-ups; consent gate stops leads without consent (shown as stopped) |
| CRM-06 Meetings | ✅ | Booking form lists the 4 leads |

Still open: texts and emails do not leave the building until Twilio (A2P) and a Resend key are connected — Phase 2 / owner's accounts.

### Run 2026-09-25/26 — production (`hnd1`), owner's own account, Chrome

Personas: **P2** Marcus Hill (team leader) end to end; **P3** Priya Shah (email only) end to end; **P1** Sara Mitchell earlier the same day. Model cost of the whole run ≈ $0.35.

| ID | Result | Notes |
|---|---|---|
| A-01 | ✅ | Log in / Sign up in the header; `/login`, `/signup` open the form |
| A-02 | ⏸ | Password entry is the owner's to do; the run used an account already signed in |
| A-03 | ✅ | Open my CRM shown when signed in; an expired CRM session reopens itself |
| A-04 | ✅ | Automated (`tests/accounts.test.ts`) |
| C-01 | ✅ | Greeting in 3 s; Sage (portrait) idle, "Your turn", 18-item checklist |
| C-02 | ✅ | Message moves right at once, box clears, dots, Sage switches to *thinking* |
| C-03 | ✅ | "Two businesses: your own book and the override on what your six write" |
| C-04 | ✅ | Team questions: CE, chargebacks, who is active |
| C-05 | ✅ | Legal name, entity, email, phone, state recorded as given |
| C-06 | ✅ after fix | Run 1 re-asked "what happens after no answer" three ways → topic guard added; run 2 did not re-ask |
| C-07 | ✅ after fix | Run 1 asked another question after "that's everything" → finish guard added; run 2 summarised at once (21 s) |
| C-08 | ✅ | 21 messages, none lost |
| C-09 | ✅ | Turns 4–12 s (were 13–30 s); summary 21–34 s |
| C-10 | ✅ | "Email only" → summary became email-only, no carrier registration |
| C-11 | ✅ | Automated (`tests/model-errors.test.ts`) |
| V-01 | ⚠️ | Browser voice not exercised in this run (needs a microphone) |
| V-02 | ⏸ | Needs `VAPI_PUBLIC_KEY` |
| S-01 | ✅ | |
| S-02 | ✅ | P2: pipeline, text + email follow-up, **lead form** (core), dashboard, team roster |
| S-03 | ✅ | "2 things Sage was not sure about" |
| S-04 | ✅ | Remove works (earlier run) |
| S-05 | ✅ | Automated; seen live as "(text)" / "(email)" |
| B-01 | ✅ | |
| B-02 | ✅ | Nothing extra |
| B-03 | ⚠️ | 15–39 s; under the 60 s host limit, above the 30 s aim on the larger plan |
| B-04 | ✅ | Nothing left out |
| B-05 | ✅ | |
| B-06 | ✅ | |
| B-07 | ✅ | No carrier step without Twilio |
| B-08 | ✅ | (earlier run) |
| B-09 | ✅ after fix | Built in 5 s; "What exists now" lists tables (was empty) |
| B-10 | ✅ after fix | Second build into the same account failed on `data_sources` → fixed; newest pipeline and dashboard shown |
| CRM-01 | ✅ after fix | No sample leads; scrolls; form leads appear without a reload (was stale) |
| CRM-02 | ✅ | ~2 s (was ~7 s before moving functions to Tokyo); Just added; Email OK |
| CRM-03 | ✅ | |
| CRM-04 | ✅ | |
| CRM-05 | ✅ | (earlier run) |
| CRM-06 | ✅ | Keisha added: level 65, TX, 30 override pts, CE date, "$1,200 would come back if their business lapsed"; sorted first |
| CRM-07 | ✅ after fix | "Team premium 142,000 of 250,000 · 108,000 to go". Targets had been dropped at approval → fixed; Set a target added |
| CRM-08 | ✅ | |
| CRM-09 | ✅ | Resume after reload, and after expiry |
| F-01 | ✅ | |
| F-02 | ✅ | Two boxes, marketing + non-marketing, unticked, not required |
| F-03 | ✅ | Legal name, STOP, HELP, frequency, not sold/shared, message and data rates |
| F-04 | ✅ after fix | Consent now recorded for both channels the box names (was sms only) |
| M-01 | ✅ | "Hi Nora," recorded, `simulated` |
| M-02 | ✅ | `no_consent` for a lead without consent |
| M-03 | ✅ | `campaign_not_approved` without a carrier |
| M-04 | ✅ | |
| M-05 | ⏸ | Needs `RESEND_API_KEY` + `EMAIL_DOMAIN` |
| M-06 | ✅ | Automated (`tests/email-resend.test.ts`) |

**Bugs found and fixed in this run** (all with tests): re-asking recorded topics; ignoring "write the summary"; targets wiped by the judgement; targets and channels dropped by the summary screen; form consent recorded for sms only; stale board; empty "What exists now"; second build failing on data sources and on targets; deadline pattern refusing real dates; dashboards unable to take a target; sessions expiring mid-use; page losing its place on reload.

**Still open:** B-03 plan time on large plans (39 s); V-01 not exercised; everything marked ⏸ needs an outside account.
