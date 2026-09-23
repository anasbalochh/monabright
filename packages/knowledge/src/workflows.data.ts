/**
 * GENERATED — do not edit.
 *
 * Workflow Build Library, version 1.0. 58 entries.
 * Produced by scripts/import.mjs from data/. Change the source document and
 * run `npm run import -w @monabright/knowledge`.
 */
import type { WorkflowEntry } from './types.js';

export const WORKFLOWS_VERSION = "1.0";

export const WORKFLOW_ENTRIES: WorkflowEntry[] = [
  {
    "id": "WFB-RUL-001",
    "kind": "RUL",
    "title": "One stage tag at a time",
    "status": "built",
    "fields": {
      "Rule": "A contact holds exactly one client stage tag at any moment. Every workflow that adds a new stage tag first removes the old one. If an old tag is left on, re adding it later fires nothing, because the system thinks it never left.",
      "Why": "Found in testing. Clean handoffs keep every workflow able to fire again."
    }
  },
  {
    "id": "WFB-RUL-002",
    "kind": "RUL",
    "title": "Straight lines, no reply branches",
    "status": "built",
    "fields": {
      "Rule": "Build messaging workflows as straight lines of wait then send. Do not build branch nodes that try to detect a reply. Turn on the Stop on Response setting in the workflow's Settings tab instead.",
      "Why": "Reply detection branches kept breaking in testing and needed extra tags and tasks. Stop on Response removes the contact the moment they reply by text, email or call.",
      "Exception": "A compliance document chase must NOT use Stop on Response, because a reply should not cancel the reminders."
    }
  },
  {
    "id": "WFB-RUL-003",
    "kind": "RUL",
    "title": "Reply alerts live in one shared workflow",
    "status": "built",
    "fields": {
      "Rule": "One workflow (Notify Owner on Reply) covers every messaging sequence. It sends the owner a text, removes the stage tag, and moves the pipeline card to Interested Lead. Do not build a reply alert inside each sequence."
    }
  },
  {
    "id": "WFB-RUL-004",
    "kind": "RUL",
    "title": "Internal text instead of task",
    "status": "built",
    "fields": {
      "Rule": "Never use the Create Task step. Wait out the old due date, then send an internal SMS to the owner's own phone with the contact's first name and the reason. On two owner accounts branch once on the lead source tag and default to one owner if neither tag is present.",
      "Why": "Agents work from their phones, not the CRM. A text at the right moment gets done, a task list does not."
    }
  },
  {
    "id": "WFB-RUL-005",
    "kind": "RUL",
    "title": "Custom Values for every link",
    "status": "built",
    "fields": {
      "Rule": "Store the video meeting link, booking link and any standing link as location wide Custom Values and merge them in. Never paste a raw URL into a message."
    }
  },
  {
    "id": "WFB-RUL-006",
    "kind": "RUL",
    "title": "Join Here for the close in send",
    "status": "built",
    "fields": {
      "Rule": "Early sends (on booking, day before) carry the plain link inside a sentence. Close in sends (2 hours before, day of training) are the go join now moment: put \"Join Here:\" on its own line before the link in a text. Text messages cannot show a real button. If the touchpoint is an email, use a real button element."
    }
  },
  {
    "id": "WFB-RUL-007",
    "kind": "RUL",
    "title": "Text is the default channel",
    "status": "built",
    "fields": {
      "Rule": "Use SMS as the main channel because agents feel it is more professional and gets read. Use email only where a link, card, video or document is needed. Keep texts short and from the agent's own name, not the business name. Group chat apps stay outside the CRM."
    }
  },
  {
    "id": "WFB-RUL-008",
    "kind": "RUL",
    "title": "Build one, test, then duplicate",
    "status": "built",
    "fields": {
      "Rule": "Build the first workflow in a family (for example the first holiday) and confirm it fires before duplicating. Duplicate an existing workflow instead of rebuilding when the shape is the same."
    }
  },
  {
    "id": "WFB-RUL-009",
    "kind": "RUL",
    "title": "Keep everything unpublished until review",
    "status": "built",
    "fields": {
      "Rule": "Do not publish any workflow until the owner has seen it. A published workflow with bracket placeholders sends messy text to real contacts. Turn on and test with one internal contact first."
    }
  },
  {
    "id": "WFB-RUL-010",
    "kind": "RUL",
    "title": "Refresh seasonal copy on a schedule",
    "status": "built",
    "fields": {
      "Rule": "Anything sent every year (birthdays, holidays) needs a reminder to the owner to swap the wording so clients never get the same message twice. Build one year at a time, not five years of preloaded messages."
    }
  },
  {
    "id": "WFB-RUL-011",
    "kind": "RUL",
    "title": "Copy comes from the owner and the template sheet",
    "status": "built",
    "fields": {
      "Rule": "Message wording lives in the messaging templates workbook, one sheet per account. If a message a workflow needs is missing, list it and tell the owner rather than inventing it. Copy that mentions products, tax or health needs the owner's approval."
    }
  },
  {
    "id": "WFB-OBJ-001",
    "kind": "OBJ",
    "title": "Contact custom fields",
    "status": "built",
    "fields": {
      "Fields": "Where We Met (text, required), First Name, Last Name, Date of Birth (full year required), Appointment Date, Recruit Date, Platform Registration Date, License Exam Status (Not Started, Studying, Scheduled, Passed). Address stays as separate street, city, state or province, postal code fields.",
      "Note": "Add per account fields when a workflow needs them: Referred By, Compliance Stage, Acknowledged Date, Replacement, Next Session Date."
    }
  },
  {
    "id": "WFB-OBJ-002",
    "kind": "OBJ",
    "title": "Policy custom object",
    "status": "built",
    "fields": {
      "Fields": "Policy Date, Policy Number, Insured Name, Insured Date of Birth, Carrier Name, Product Type (dropdown, options per account), Premium Amount, Coverage Amount, Frequency of Premium, Policy Renewal Date, Policy Review Completed, Agent Name, Agent Code.",
      "Setup": "Associate the object to Contact, one contact to many policies. Import with the Custom Object importer, mapped to the owner contact, not the contact importer.",
      "Why": "A parent with several children's policies would otherwise be treated as one duplicate contact and lose the other policies.",
      "Check": "Confirm the date reminder trigger works on a custom object date field on each sub account before wiring the anniversary workflow to it."
    }
  },
  {
    "id": "WFB-OBJ-003",
    "kind": "OBJ",
    "title": "Tag families",
    "status": "built",
    "fields": {
      "Tags": "lead source (only on two owner accounts), temperature (cold-lead, warm-lead), client stage (cold-lead, warm-lead, interested-lead, no-show, thinking-it-over, client, in-force-client, lead-dormant), agent stage (agent, recruit, licensed-agent, at-risk-dropoff). Account specific tags such as compliance and pom are added only where needed."
    }
  },
  {
    "id": "WFB-OBJ-004",
    "kind": "OBJ",
    "title": "Client pipeline",
    "status": "built",
    "fields": {
      "Stages": "Cold Lead, Warm Lead, Interested Lead, Appointment Booked, No Show, Thinking It Over, Client (won), In Force Client (won). Create Opportunity only in the two first touch workflows. Every other workflow uses Find Opportunity then Update Opportunity, and Update fails without a Find step earlier in the same workflow.",
      "Known tradeoff": "A person who goes cold, dormant, then cold again gets a second card. Accept this until duplicates pile up."
    }
  },
  {
    "id": "WFB-OBJ-005",
    "kind": "OBJ",
    "title": "Calendars",
    "status": "built",
    "fields": {
      "Setup": "One calendar per meeting type (intro call, review, onboarding), all linked to one shared availability and the owner's Google Calendar so nothing double books. Delete unused test calendars. A hybrid is allowed: keep a calendar the agent alone uses and book prospects onto it by hand so reminders still fire."
    }
  },
  {
    "id": "WFB-OBJ-006",
    "kind": "OBJ",
    "title": "Custom Values checklist",
    "status": "built",
    "fields": {
      "Values": "Zoom Link, Booking Link, Owner Cell, business name and sender, plus any standing link a workflow uses (compliance form, resource folder, dashboard, event page)."
    }
  },
  {
    "id": "WFB-ARC-001",
    "kind": "ARC",
    "title": "First touch, cold contact",
    "status": "built",
    "fields": {
      "Use when": "The agent meets someone and takes a number without pitching.",
      "Trigger": "Tag added equals cold-lead. Stop on Response on.",
      "Steps": "1. Remove lead-dormant if present. Create Opportunity, stage Cold Lead. 2. Send text now: nice to meet you at [where we met], saving my number, no agenda. 3. Wait 2 days. Send text: thinking of you, here if you ever want to chat. 4. Wait 5 days. Send text: closing the loop so I am not filling your inbox. 5. Remove cold-lead, add lead-dormant. 6. Wait 60 days. Internal text to the owner: one more personal reach out.",
      "Exit": "Reply (Stop on Response) or the end of the sequence.",
      "Pitfalls": "No sales language. Agents met these people in shops and queues. The owner asked for a two day gap so the memory stays fresh."
    }
  },
  {
    "id": "WFB-ARC-002",
    "kind": "ARC",
    "title": "First touch, warm contact (calendar version and manual version)",
    "status": "built",
    "fields": {
      "Use when": "The contact has already talked about the business, or was referred.",
      "Trigger": "Tag added equals warm-lead. Stop on Response on.",
      "Steps": "1. Remove cold-lead and lead-dormant if present. Create Opportunity, stage Warm Lead. 2. Day 0 text with the booking link (calendar version) or asking for a good time this week (manual version). 3. Wait 2 days. Day 2 text. 4. Wait 5 days. Day 7 text: I will leave this open. 5. Remove warm-lead, add lead-dormant. Internal text to the owner after 30 days.",
      "Variations": "Referral opening line that names the referrer when a Referred By field is filled in. On a two owner account, branch once on the lead source tag so an owner without a calendar takes the manual path. The calendar booking event itself runs a small separate automation: add interested-lead, remove warm-lead and dormant, set Appointment Date."
    }
  },
  {
    "id": "WFB-ARC-003",
    "kind": "ARC",
    "title": "Reply alert",
    "status": "built",
    "fields": {
      "Use when": "Always. One shared workflow.",
      "Trigger": "Customer Replied, filtered to cold-lead, warm-lead, no-show, thinking-it-over, or recruit.",
      "Steps": "1. Remove whichever stage tag is present. Do not remove recruit. 2. If not a recruit, Find Opportunity, Update to Interested Lead. 3. Internal text to the owner (branch on lead source if two owners, default to the first owner).",
      "Pitfalls": "Test this first. It is the biggest relief for an agent who cannot keep up with replies."
    }
  },
  {
    "id": "WFB-ARC-004",
    "kind": "ARC",
    "title": "Appointment confirmation and reminders",
    "status": "built",
    "fields": {
      "Use when": "Anyone has a meeting on the calendar.",
      "Trigger": "Tag interested-lead plus Appointment Date filled in (manual accounts), or a calendar booking event (calendar accounts).",
      "Steps": "1. Remove cold-lead, warm-lead, no-show, lead-dormant. Update pipeline to Appointment Booked. 2. Text now with confirmation and video link. 3. Wait until 24 hours before. Text with the plain link. 4. Wait until 2 hours before. Text with Join Here. 5. Optional: wait until 15 minutes before. Text with Join Here. 6. Wait until the appointment has passed. The agent then applies showed or no-show by hand.",
      "Pitfalls": "Reminders count from the real booked time. Two owners use different video links. Show times in the recipient's zone when contacts are spread out."
    }
  },
  {
    "id": "WFB-ARC-005",
    "kind": "ARC",
    "title": "No show recovery",
    "status": "built",
    "fields": {
      "Trigger": "Tag added equals no-show. Stop on Response on.",
      "Steps": "1. Update pipeline to No Show. 2. Text now: sorry we missed each other, life happens, here is a new time (link if a calendar exists). 3. Wait 2 days. Text: checking back in. 4. Wait 3 days. Internal text to the owner: call directly. 5. Remove no-show, add lead-dormant. After 30 days, internal text to the owner."
    }
  },
  {
    "id": "WFB-ARC-006",
    "kind": "ARC",
    "title": "Thinking it over follow up",
    "status": "built",
    "fields": {
      "Trigger": "Tag added equals thinking-it-over. Stop on Response on.",
      "Steps": "1. Update pipeline to Thinking It Over. 2. Wait 3 days. Text: checking in like I promised. 3. Wait 4 days. Text: no pressure, keeping you in mind. 4. Wait 4 to 7 days. Final text giving space, with the booking link if a calendar exists. The owner's cadence varies: day 3, 7, 14 or day 3, 7, 11. 5. Remove tag, add lead-dormant. After 30 to 60 days, internal text to the owner."
    }
  },
  {
    "id": "WFB-ARC-007",
    "kind": "ARC",
    "title": "New client onboarding and portal setup",
    "status": "built",
    "fields": {
      "Trigger": "Tag added equals client or in-force-client.",
      "Steps": "1. Remove every earlier stage tag. Find Opportunity, Update to Client (won). 2. Text now: congratulations, your policy is in place. 3. Email straight after: welcome, a walkthrough video, and the portal link for the client's carrier (branch on Carrier Name when carriers have different portals). 4. Wait 3 days. If not confirmed, text check in. Wait 4 more days. If still not confirmed, internal text to the owner to call and walk through it.",
      "Pitfalls": "An owner with several policies has several carriers, so send this one by hand until it is rebuilt per policy record. Do not reuse another country's portal links."
    }
  },
  {
    "id": "WFB-ARC-008",
    "kind": "ARC",
    "title": "In force value series (long drip)",
    "status": "built",
    "fields": {
      "Trigger": "Tag added equals in-force-client.",
      "Shape": "One straight line, wait then send, repeated 16 times, no branch, no loop, no tags changed inside.",
      "Steps": "1. Update pipeline to In Force Client (won). 2. Email 1 now. Then wait 26 to 33 days between each of the remaining 15 emails, about one a month for two years. 3. End. Content themes (order per account product mix): why you said yes, a real story with names changed, what the policy takes off the table, tax treatment in plain terms, beneficiaries, life changes, a second story, savings versus insurance, cost of waiting, health and age at purchase, annual review invite, referral request (placed after value), legacy, and a closing \"still glad you said yes\".",
      "Pitfalls": "Compliance sensitive. The owner approves all wording. Never promise returns or guarantees. Segregated fund style wording must go only to contacts with that product. Set the From name to the agent. Some owners prefer to write their own copy, ship placeholders and let them replace it."
    }
  },
  {
    "id": "WFB-ARC-009",
    "kind": "ARC",
    "title": "Annual policy review",
    "status": "draft",
    "fields": {
      "Trigger": "Date reminder on Policy Renewal Date, yearly, built on the Policy object.",
      "Steps": "1. Reset Policy Review Completed to No. 2. Text now to the associated contact: 15 minutes to review your policy (booking link if a calendar exists). 3. Wait 5 minutes. Email with anniversary wording. 4. Wait 2 days. If not booked, internal text to the owner. Wait 5 days. Second internal text (\"if you already reached out, disregard\"). 5. The agent flips Policy Review Completed to Yes when done.",
      "Pitfalls": "Confirm the custom object date trigger exists on each sub account. Word it around the anniversary so legacy clients are covered by the same workflow."
    }
  },
  {
    "id": "WFB-ARC-010",
    "kind": "ARC",
    "title": "Birthday (client and agent)",
    "status": "built",
    "fields": {
      "Trigger": "Birthday Reminder trigger type. Date reminder types do not show Date of Birth.",
      "Steps": "1. Filter: client version excludes the agent tag, agent version requires it. 2. Text the person. 3. Optional email card, with the owner copied by BCC. 4. Internal text to the owner with the name and number, as a nudge to call. Text has no BCC, so this stands in for it.",
      "Pitfalls": "Date of Birth must include the year or the import fails. Person who is both client and agent gets only the agent version."
    }
  },
  {
    "id": "WFB-ARC-011",
    "kind": "ARC",
    "title": "Holidays",
    "status": "built",
    "fields": {
      "Trigger": "Recurring, yearly, one small workflow per holiday.",
      "Steps": "1. On the reminder date (30 days before), internal text to the owner to check the wording. 2. Wait 30 days. Send the text on the day. 3. Add owner reminders to swap wording mid year and after Christmas.",
      "Rules": "Fixed dates only, four a year: New Year's Day, Valentine's Day, a national day (July 4 in the US, Canada Day in Canada), Christmas. No moving holidays. Filter out agents unless the owner wants them included."
    }
  },
  {
    "id": "WFB-ARC-012",
    "kind": "ARC",
    "title": "Recruit onboarding and license watch",
    "status": "built",
    "fields": {
      "Trigger": "Tag added equals recruit, with Recruit Date and Platform Registration Date filled in. Stop on Response on.",
      "Steps": "1. Add agent tag. Text welcome now. Email with resources after 15 minutes. 2. Wait 7 days. Text check in, worded by License Exam Status. 3. Wait 1 day. Internal text: call this recruit. Repeat at day 14. 4. Wait until 3 months before the deadline (about 6 months after platform registration on the US 9 month rule). If not Passed, add at-risk-dropoff, alert the owner, and text the recruit.",
      "Pitfalls": "The exam status is set by hand, the licensing system is not connected. Confirm the deadline for any country outside the US."
    }
  },
  {
    "id": "WFB-ARC-013",
    "kind": "ARC",
    "title": "License passed and welcome",
    "status": "built",
    "fields": {
      "Trigger": "License Exam Status updated to Passed, then tag added equals licensed-agent. Steps (two small workflows): 1. Mechanics: remove recruit and at-risk-dropoff, add licensed-agent, leave the agent tag. 2. Welcome: text congratulations, email with next steps, then a booking link for an onboarding call (or an internal text to the owner after 2 days if there is no calendar)."
    }
  },
  {
    "id": "WFB-ARC-014",
    "kind": "ARC",
    "title": "Weekly training or workshop reminder",
    "status": "built",
    "fields": {
      "Trigger": "Scheduler, weekly, on the day before only. Filter: licensed-agent.",
      "Steps": "1. Text now: training is tomorrow, [day] at [time], with the link. 2. Wait until a recurring window opens on training day, a few hours before. Text with Join Here.",
      "Pitfalls": "Checking two trigger days causes double sends. Filter to licensed agents so recruits still studying are not pulled in. Show several time zones if agents are spread out. Add a Friday internal text so the leader swaps the flyer."
    }
  },
  {
    "id": "WFB-ARC-015",
    "kind": "ARC",
    "title": "Compliance document sequence",
    "status": "draft",
    "fields": {
      "Use when": "The agent must send disclosures and acknowledgments in a set order (for example Canadian replacement business).",
      "Trigger": "Tag added equals compliance. Do not use Stop on Response.",
      "Steps": "1. Set Compliance Stage to Disclosure Sent. Email the agent disclosure with a link to the acknowledgment form. 2. Wait the set gap. Set Reason Why Sent. Email the reason why letter. 3. Wait the set gap. If not acknowledged, internal text to the owner. Wait again, second internal text. 4. Wait Until Condition Met: Compliance Stage equals Acknowledged, no fixed cap. Then close out.",
      "Pitfalls": "Document names, order and spacing must come from the WFG Canada compliance map. A GoHighLevel form can set the stage automatically, a Google Form cannot. Keep a signature tool only where an audit trail is truly required."
    }
  },
  {
    "id": "WFB-ARC-016",
    "kind": "ARC",
    "title": "Recurring event, before and after",
    "status": "draft",
    "fields": {
      "Use when": "The agent runs a repeating public session outside the CRM.",
      "Trigger": "Tag added (pom style) with a Next Session Date field.",
      "Steps": "1. Pre: registration confirmation, then a text the day before and a Join Here text a few hours before, timed off Next Session Date. 2. Post: a separate workflow, one thank you to everyone who registered, attended or not. 3. After it fires, remove the tag and clear Next Session Date so next week can retag.",
      "Pitfalls": "The event has its own standing link, not the personal meeting room. Registrations must reach the CRM through an automation, a weekly import or a CRM form."
    }
  },
  {
    "id": "WFB-SCN-001",
    "kind": "SCN",
    "title": "Solo advisor who meets people in person",
    "status": "built",
    "fields": {
      "Build": "ARC-001, 002, 003, 004, 005, 006, 007, 008, 009, 010, 011. Skip lead source tags. All internal texts to the one owner."
    }
  },
  {
    "id": "WFB-SCN-002",
    "kind": "SCN",
    "title": "Two owner team (couple or partners)",
    "status": "built",
    "fields": {
      "Build": "As solo, plus lead source tags and one lead source branch in the first touch, reply alert and reminder workflows. Give each owner their own video link if they use different ones. Decide per owner whether they use the calendar."
    }
  },
  {
    "id": "WFB-SCN-003",
    "kind": "SCN",
    "title": "Team leader with many recruits",
    "status": "built",
    "fields": {
      "Build": "ARC-012, 013, 014, 010 (agent version). Add the at-risk flag and a weekly leader digest (see NEXT). Keep a resource folder link and orientation checklist ready."
    }
  },
  {
    "id": "WFB-SCN-004",
    "kind": "SCN",
    "title": "Advisor who runs a recurring public event",
    "status": "draft",
    "fields": {
      "Build": "ARC-016 plus a registration path into the CRM. Tag registrants so new prospects are separated from clients and agents. Add a follow up that moves new prospects into a warm sequence."
    }
  },
  {
    "id": "WFB-SCN-005",
    "kind": "SCN",
    "title": "Advisor in a country other than the US",
    "status": "draft",
    "fields": {
      "Build": "The same patterns, with local product options, local compliance workflow (ARC-015), local holidays, local portals, province in place of state, and local currency. Confirm licensing windows and messaging consent rules before building. Do not reuse US portal links or US product terms."
    }
  },
  {
    "id": "WFB-SCN-006",
    "kind": "SCN",
    "title": "Part time agent with a day job",
    "status": "built",
    "fields": {
      "Build": "ARC-001 to 003 without a public booking calendar, asking for a good time instead. Prefer evening and weekend wording. Keep messages short."
    }
  },
  {
    "id": "WFB-SCN-007",
    "kind": "SCN",
    "title": "New account with requirements still being gathered",
    "status": "built",
    "fields": {
      "Build": "Nothing yet. Collect the intake list (section 5) first. Copy the closest existing account only after the owner confirms scope."
    }
  },
  {
    "id": "WFB-CHK-001",
    "kind": "CHK",
    "title": "Intake questions before building",
    "status": "built",
    "fields": {
      "List": "Solo or two owners. Calendar or manual booking. Owner cell numbers. Video link and booking link. Country and province. Products sold and carriers with their portal links. Whether they run a recurring event. Whether they have recruits and the licensing deadline. Which holidays. Who approves the value series copy. Whether contacts have texting consent. Sender name and business address for emails."
    }
  },
  {
    "id": "WFB-CHK-002",
    "kind": "CHK",
    "title": "Build order",
    "status": "built",
    "fields": {
      "Order": "Custom fields, tags, pipeline, Policy object, Custom Values, calendars. Then ARC-003 (reply alert) and ARC-001, 002. Then 004 to 007. Then the long and dated ones (008 to 011). Then the agent side (012 to 014). Then account specific ones (015, 016). Test each with one internal contact. Publish only after the owner review call."
    }
  },
  {
    "id": "WFB-CHK-003",
    "kind": "CHK",
    "title": "Import",
    "status": "built",
    "fields": {
      "Steps": "The owner fills the import sheet (client tab and agent tab, plus a policy tab if needed). Import contacts first, then policies through the custom object importer, linked to the owner contacts. Dates as MM/DD/YYYY with a four digit year. Only import people who agreed to be contacted."
    }
  },
  {
    "id": "WFB-GOT-001",
    "kind": "GOT",
    "title": "Update Opportunity needs Find Opportunity",
    "status": "built",
    "fields": {
      "Detail": "Update Opportunity refuses to run without a Find Opportunity step earlier in the same workflow. Create Opportunity is only for the first touch."
    }
  },
  {
    "id": "WFB-GOT-002",
    "kind": "GOT",
    "title": "Double sends on scheduled workflows",
    "status": "built",
    "fields": {
      "Detail": "Checking both the day before and the day of in a weekly scheduler sends twice. Trigger on one day and use a recurring wait for the second send."
    }
  },
  {
    "id": "WFB-GOT-003",
    "kind": "GOT",
    "title": "Old tags silently block re entry",
    "status": "built",
    "fields": {
      "Detail": "A tag that was never removed cannot fire its workflow again. Always remove stage tags in the handoff."
    }
  },
  {
    "id": "WFB-GOT-004",
    "kind": "GOT",
    "title": "Birthdays need the year",
    "status": "built",
    "fields": {
      "Detail": "A birthday without a year does not import cleanly and the date reminder ignores it. Use the dedicated Birthday Reminder trigger, not a date reminder."
    }
  },
  {
    "id": "WFB-GOT-005",
    "kind": "GOT",
    "title": "Text has no BCC or buttons",
    "status": "built",
    "fields": {
      "Detail": "Send the owner an internal text instead of a BCC. Use a \"Join Here:\" line instead of a button."
    }
  },
  {
    "id": "WFB-GOT-006",
    "kind": "GOT",
    "title": "Product Type and Carrier should be dropdowns",
    "status": "built",
    "fields": {
      "Detail": "Typed carrier names drift. Use dropdowns so the portal setup email can branch on carrier."
    }
  },
  {
    "id": "WFB-GOT-007",
    "kind": "GOT",
    "title": "Odd wait lengths",
    "status": "draft",
    "fields": {
      "Detail": "A 5 minute wait beside 2 day and 5 day waits looks like a typo. Built as heard, flagged with the owner. Ask before assuming."
    }
  },
  {
    "id": "WFB-GOT-008",
    "kind": "GOT",
    "title": "Overbooking across calendars",
    "status": "built",
    "fields": {
      "Detail": "Link every calendar to one shared availability and the owner's external calendar so one calendar's booking blocks the others."
    }
  },
  {
    "id": "WFB-NXT-001",
    "kind": "NXT",
    "title": "Referral thank you",
    "status": "suggested",
    "fields": {
      "Idea": "When a client or contact is tagged as referred and becomes a client, send the referrer a short personal thank you and alert the owner.",
      "Why": "Referrals are the main lead source for several advisors."
    }
  },
  {
    "id": "WFB-NXT-002",
    "kind": "NXT",
    "title": "Policy lapse warning",
    "status": "suggested",
    "fields": {
      "Idea": "A workflow keyed to a missed payment or a date field that texts the owner early so they can reach the client before the policy lapses or charges back.",
      "Why": "Chargebacks are a documented pain point (see the knowledge base COM and DEB sections). Needs a payment status source."
    }
  },
  {
    "id": "WFB-NXT-003",
    "kind": "NXT",
    "title": "License and CE renewal reminders",
    "status": "suggested",
    "fields": {
      "Idea": "A date reminder on license expiry and CE deadlines that texts the agent and their leader 90, 60 and 30 days out.",
      "Why": "Compliance and licensing entries in the knowledge base show the deadlines. Needs a license expiry field."
    }
  },
  {
    "id": "WFB-NXT-004",
    "kind": "NXT",
    "title": "Weekly leader digest",
    "status": "suggested",
    "fields": {
      "Idea": "A weekly text to the team leader listing recruits flagged at risk, replies waiting, and clients due for review.",
      "Why": "Answers the \"who is falling behind\" question without opening the CRM."
    }
  },
  {
    "id": "WFB-NXT-005",
    "kind": "NXT",
    "title": "Post event new prospect move",
    "status": "suggested",
    "fields": {
      "Idea": "After the event thank you, move registrants who are not clients or agents into a warm sequence. Confirm the owner is comfortable with the extra texting volume first."
    }
  },
  {
    "id": "WFB-NXT-006",
    "kind": "NXT",
    "title": "Referral request after a milestone",
    "status": "suggested",
    "fields": {
      "Idea": "After a review is marked completed, wait a few days and send a soft referral request.",
      "Why": "Turns the annual review into a referral moment. Keep wording plain and low pressure."
    }
  },
  {
    "id": "WFB-NXT-007",
    "kind": "NXT",
    "title": "New recruit stall rescue",
    "status": "suggested",
    "fields": {
      "Idea": "If a recruit has been silent for 21 days, send a warmer message from the leader and offer a call slot, then alert the leader."
    }
  }
];
