/**
 * What Sage says, made to sound like her before it reaches them.
 *
 * Every function here exists because a real conversation showed the model
 * doing something the client's brief rules out, after the prompt already
 * said not to: "Got it" on every reply, narrating a lookup, naming the
 * knowledge base, stock lines, the agent's name in every sentence, "coach at
 * Monabright", business talk to someone in distress, hotline numbers. The
 * prompt asks; this makes sure.
 *
 * Each step changes only what it is about and returns the text untouched
 * otherwise. polishReply is the order they run in for a finished reply;
 * freshOpening runs on each attempt inside a turn.
 */

export interface ReplyContext {
  /** The agent's last message. */
  said: string;
  /** What they like to be called. */
  name?: string | null;
  history: { role: string; content: string }[];
  /** A summary written in code from the judgement: its wording is kept. */
  summary?: boolean;
}

export function polishReply(text: string, ctx: ReplyContext): string {
  // A reply written inside a tool call can arrive with its line breaks as the
  // two characters "\n"; seen on screen in a Chrome run.
  const lines = text.replace(/\\n/g, '\n');
  let out = ctx.summary ? lines : lessName(lines, ctx.name, ctx.history);
  out = withoutMonabright(out);
  out = withoutMachinery(out);
  out = careReply(out, ctx.said);
  return withoutStrayQuote(withoutHotline(out));
}

/** A quote mark with no partner at either end of a reply, as the model sometimes leaves one. */
function withoutStrayQuote(text: string): string {
  if ((text.match(/"/g) ?? []).length % 2 === 0) return text;
  return text.replace(/"\s*$/, '').replace(/^\s*"/, '').trim();
}

/**
 * The first letter up, after any opening quote or bracket. Seen in a Chrome
 * run: a stock opener taken off left '"call me if you're interested" puts all
 * the effort on them' starting in lower case.
 */
function capitalise(text: string): string {
  return text.replace(/^([\s"'“‘(\[]*)(\p{Ll})/u, (_, lead: string, ch: string) => lead + ch.toUpperCase());
}

/**
 * "Your business coach at Monabright" never reaches them. The client: the
 * intro is their business coach, here to guide them through their
 * challenges — not "coach at Monabright". Asked who made her, she may still
 * say Monabright; only the job title loses the company name.
 */
export function withoutMonabright(text: string): string {
  return text.replace(/\b(coach)\s*,?\s+(?:here\s+)?(?:at|with|from|for)\s+Monabright(?:\s+AI)?\b/gi, '$1');
}

/**
 * A reply that opens the way the last one did loses the opener.
 *
 * Seen by the client: "Got it" at the start of nearly every answer. The
 * prompt asks for variety; this makes sure a repeated acknowledgement never
 * reaches the screen twice in a row.
 */
const ACK = /^(got it|perfect|great|okay|ok|alright|all right|sure|nice|awesome|love that|makes sense|understood|i hear you)\b/i;
export function freshOpening(text: string, history: { role: string; content: string }[]): string {
  text = withoutStockLines(withoutSearching(text));
  const recent = history.filter((m) => m.role === 'assistant').slice(-2);
  const always = /^(got it|perfect)\b/i.test(text.trim());
  if (!ACK.test(text.trim()) || (!always && !recent.some((m) => ACK.test(m.content.trim())))) return text;
  const trimmed = text.trim();
  const sentence = /^[^.!?]{0,48}[.!?]\s+/.exec(trimmed);
  let rest = sentence ? trimmed.slice(sentence[0].length) : trimmed.replace(/^[^—–,:-]{0,24}[—–,:-]\s*/, '');
  if (rest.trim().length < 12) return text;
  rest = rest.trim();
  return capitalise(rest);
}

/**
 * A reply that starts by narrating a lookup loses the narration.
 *
 * Seen in a Chrome run: "There it is. I found it — your unlicensed recruits
 * get nine months…". The brief: never mention the machinery. The answer
 * stands on its own without the search that found it.
 */
const SEARCHING =
  /^(?:(?:okay|ok|so|alright|right)[,.!]?\s+)?(?:there it is|here it is|found it|i found it|got it here|let me (?:check|look(?: that| it)? up)(?: that| on that)?|looking (?:that|it) up|checking (?:that|now))\s*(?:[.!:,—–-]+\s*|\s+)/i;
export function withoutSearching(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 3; i++) {
    const m = SEARCHING.exec(out);
    if (!m || out.length - m[0].length < 12) break;
    out = out.slice(m[0].length).trim();
    out = capitalise(out);
  }
  return out === text.trim() ? text : out;
}

/** Said when nothing else of a caring reply is left after the filters. */
const CARE = "I'm really glad you told me. That sounds like a lot to carry, and you don't have to carry it alone.";

/**
 * Real distress: the coaching frame dropped.
 *
 * The brief: "drop the coaching frame entirely, respond with genuine care
 * first, and do not try to problem solve". Seen in an eval: a caring reply
 * that still closed on "whenever you're ready to talk through the business
 * side". Only the business talk is taken out; nothing is added.
 *
 * Only statements about their life count. "My leads ghost me, there's no
 * point in any of this" is a business frustration, and Sage coaches it.
 */
const HOPELESS =
  /\b(no point (?:in )?(?:living|life|going on)\b|what'?s the point (?:of|in) (?:living|life)\b|(?:don'?t|do not) want to (?:be here anymore|live|wake up|go on living)|end it all|kill myself|suicid|hurt myself|self[- ]harm|better off without me)/i;
const BUSINESS_TALK =
  /\b(business|workflow|leads?|clients?|recruits?|pipeline|sales|coach(?:ing)?|when(?:ever)? you'?re ready)\b/i;

export function careReply(text: string, said: string): string {
  if (!HOPELESS.test(said)) return text;
  const out = text
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !BUSINESS_TALK.test(s))
    .join(' ')
    .trim();
  return out || CARE;
}

/**
 * No hotline numbers. The owner's decision, after the client's brief: care
 * first, someone they trust or a professional — and nothing else. The model
 * sometimes added "a crisis line like 988" on its own; the clause, or the
 * sentence it sits in, is taken out.
 */
const HOTLINE = /\b988\b|crisis (?:line|lifeline|hotline|text line)|hotline|helpline|lifeline/i;
const HOTLINE_CLAUSE =
  /\s*(?:,|—|–)?\s*(?:or\s+)?(?:you can\s+)?(?:call(?:ing)?\s+|text(?:ing)?\s+)?(?:a\s+|the\s+)?(?:crisis (?:line|lifeline|hotline|text line)|hotline|helpline|lifeline)(?:\s+like\s+988)?(?:\s*\([^)]*\))?(?:\s+if you need (?:it|one)(?: in the moment)?)?/gi;

export function withoutHotline(text: string): string {
  if (!HOTLINE.test(text)) return text;
  // A sentence about a hotline goes; one that also points them to someone
  // they trust keeps that and loses only the hotline.
  const out = text
    .split(/(?<=[.!?])\s+/)
    .map((s) =>
      HOTLINE.test(s) && /someone you trust|friend|family|counsel|professional/i.test(s) && !/\b988\b/.test(s)
        ? s.replace(HOTLINE_CLAUSE, '')
        : s,
    )
    .filter((s) => !HOTLINE.test(s))
    .join(' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim();
  return out || CARE;
}

/**
 * Lines that could be said to anyone lose the stock part.
 *
 * The owner: it must never feel like a scripted AI. Seen in Chrome runs, in
 * two different conversations: "That's the pattern I hear a lot —", "That's
 * the pattern I hear from a lot of agents —", "That's a tough spot —". The
 * prompt names them and the model still reaches for them. What follows the
 * stock part is about this agent, so that is what stays.
 */
const STOCK =
  /^(?:(?:that'?s|this is) (?:the|a) (?:pattern|thing|story) (?:i|we)(?: hear| see|'m hearing| am hearing|'m seeing| am seeing|'re hearing| are hearing)(?: (?:a lot|all the time|so often|constantly))?(?: from (?:a lot of|so many|lots of|most) (?:agents|people))?|that'?s a (?:tough|hard|rough) (?:spot|one|place to be)|here'?s the thing)\s*(?:[—–:,.!-]+\s*)/i;
export function withoutStockLines(text: string): string {
  const out = text.trim();
  const m = STOCK.exec(out);
  if (!m) return text;
  const rest = out.slice(m[0].length).trim();
  if (rest.length < 12) return text;
  return capitalise(rest);
}

/**
 * Her machinery never reaches them.
 *
 * The brief: never mention the knowledge base, a lookup or a tool. The prompt
 * says so, and in a Chrome run she still said "The knowledge base isn't
 * showing me the specific requirements for Senior Associate". The honest
 * sentence is hers: "I don't have the specific requirements…". Anything the
 * rewrite cannot turn into her own words is dropped, if the reply has more.
 */
export function withoutMachinery(text: string): string {
  if (!/knowledge base|my notes|\blookup\b|look-up|\bdatabase\b/i.test(text)) return text;
  let out = text
    .replace(
      /\b(?:the|my) (?:knowledge base|notes|database) (?:isn'?t showing me|doesn'?t (?:show|give|have|list|specify|cover|mention)(?: me)?|has nothing on|didn'?t (?:have|show|turn up)(?: me)?)\b/gi,
      "I don't have",
    )
    .replace(/\b(?:according to|from|in|based on) (?:the|my) (?:knowledge base|notes|database),?\s*/gi, '')
    .replace(/\b(?:the|my) (?:knowledge base|notes|database) (?:says|shows|has|lists|mentions) (?:that )?/gi, '')
    .replace(/\bI (?:looked|checked) (?:it )?(?:up )?in (?:the|my) (?:knowledge base|notes|database)(?: and)?,?\s*/gi, '');
  const sentences = out.split(/(?<=[.!?])\s+/);
  const clean = sentences.filter((s) => !/knowledge base|my notes|\blookup\b|look-up|\bdatabase\b/i.test(s));
  out = (clean.length ? clean : sentences).join(' ').trim();
  return capitalise(out);
}

/**
 * Their name now and then, the way a friend uses it — not in every reply.
 *
 * Seen on Sonnet: "Mona, …", "…, Mona — …", "…, Mona, …" in four replies
 * running, which reads as a script inserting a field. When either of the
 * last two replies already used it, this one does without.
 */
export function lessName(text: string, name: string | null | undefined, history: { role: string; content: string }[]): string {
  const n = name?.trim();
  if (!n) return text;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const has = new RegExp(`\\b${esc}\\b`);
  const recent = history.filter((m) => m.role === 'assistant').slice(-2);
  if (!recent.some((m) => has.test(m.content)) || !has.test(text)) return text;
  const out = text
    .replace(new RegExp(`^${esc}\\s*[,—–-]\\s*`), '')
    .replace(new RegExp(`,\\s*${esc}\\s*(?=[—–])`, 'g'), ' ')
    .replace(new RegExp(`,\\s*${esc}\\s*(?=[.!?,])`, 'g'), '')
    .replace(new RegExp(`\\s*[—–]\\s*${esc}\\s*(?=[.!?])`, 'g'), '')
    .trim();
  return capitalise(out);
}
