/**
 * Small rules about turns and sessions, apart from the server so they can be tested:
 * - which session a request goes to (its thread), and which keys are conversations with a person
 * - an answer is taken from the turn's own messages (never a later one's)
 * - the note in front of the next prompt when an answer was cut off, and how much of it was heard
 * - an empty answer is asked for once more, then a short fallback is said
 * - the interruption note is kept per session
 */
/** The session key of a request: the thread when it has one (I4), else the session key or conversation it names */
export function sessionKeyOf(req: { session_key?: string | null; thread?: string | null; conversation_id?: string | null }): string {
  const key = req.session_key?.trim();
  if (key) return key;
  const thread = req.thread?.trim();
  if (thread) return `thread:${thread}`;
  const cid = req.conversation_id?.trim();
  return cid ? `conversation:${cid}` : "default";
}

/** A conversation key: continued from its saved file, its notices and memory note are a conversation's */
export function isConversationKey(key: string): boolean {
  return key.startsWith("conversation:") || key.startsWith("thread:");
}

/** The thread a key belongs to ("thread:t-1a2b" -> "t-1a2b") */
export function threadOf(key: string): string | undefined {
  return key.startsWith("thread:") ? key.slice("thread:".length) : undefined;
}

/** Sessions that are never someone's conversation: a job's, a wake-up's of its own, the warm-up, an early answer */
export function isWorkKey(key: string): boolean {
  return /^(hamster|wakeup|early|__warmup__)(:|$)/.test(key);
}

/**
 * Whether a session counts as "the last conversation" for the memory note: someone talked in it since the last
 * summary. Job and automation sessions (a hamster's, a prompt run nobody answered) never do.
 */
export function countsAsConversation(key: string, userTurnsSinceSummary: number): boolean {
  return !isWorkKey(key) && userTurnsSinceSummary > 0;
}

type Msg = { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };

function textOf(m: Msg): string {
  if (m?.role !== "assistant" || !Array.isArray(m.content)) return "";
  return (m.content as { type?: string; text?: string }[])
    .filter((c) => c?.type === "text")
    .map((c) => c.text ?? "")
    .join("");
}

/**
 * The answer of a turn: the last assistant message with text among the messages it added (from index `from` on).
 * A follow-up answered later is in later messages and never replaces it.
 */
export function answerSince(messages: readonly unknown[], from: number): string {
  for (let i = messages.length - 1; i >= Math.max(0, from); i--) {
    const t = textOf(messages[i] as Msg).trim();
    if (t) return t;
  }
  return "";
}

/** The tools called among the messages from index `from` on */
export function toolsSince(messages: readonly unknown[], from: number): string[] {
  const out: string[] = [];
  for (let i = Math.max(0, from); i < messages.length; i++) {
    const m = messages[i] as Msg;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content as { type?: string; name?: string }[]) if (c?.type === "toolCall" && c.name) out.push(c.name);
  }
  return out;
}

/** The error a turn ended with (the last message failed or was stopped), if it did */
export function failureOf(messages: readonly unknown[]): string | undefined {
  const last = messages.at(-1) as Msg | undefined;
  if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
    return last.errorMessage || last.stopReason;
  }
  return undefined;
}

/** Tools that send work to a hamster: a prompt run that used one answers [quiet], the job's report comes later */
export const DISPATCH_TOOLS = ["hamster_send"];

export function dispatchedJob(tools: readonly string[]): boolean {
  return tools.some((t) => DISPATCH_TOOLS.includes(t));
}

// ---------------------------------------------------------------------------------------------- cut off

export type CutWhy = "interrupted" | "stopped" | "aborted" | "error" | "continued";

export interface CutOff {
  why: CutWhy;
  /** the text that was sent to be spoken */
  sent: string;
  /** about how many characters of it were heard (undefined: not known) */
  heardChars?: number;
  at: number;
}

/**
 * About how much of an answer was heard when it was cut off: what was sent, as far as it could have been spoken
 * since the first words went out (`cps` characters a second). Undefined when nothing tells.
 */
export function heardChars(sent: string, firstTextAt: number | undefined, cutAt: number, cps: number): number | undefined {
  if (!sent.trim()) return 0;
  if (firstTextAt === undefined || !(cps > 0)) return undefined;
  const spoken = Math.max(0, Math.round(((cutAt - firstTextAt) / 1000) * cps));
  return Math.min(sent.length, spoken);
}

const WHY: Record<CutWhy, string> = {
  interrupted: "they interrupted it",
  stopped: "it was stopped",
  aborted: "it was dropped: a tap, the wake word, or the request went away",
  error: "an error stopped it",
  continued: "they went on talking",
};

/** Whether the person heard the whole answer (then no note is needed) */
export function heardAll(c: CutOff): boolean {
  return c.heardChars !== undefined && c.heardChars >= c.sent.trim().length && c.sent.trim().length > 0;
}

/** The note in front of the next prompt: the answer before was cut off, and how much of it was heard */
export function cutOffNote(c: CutOff): string {
  const sent = c.sent.replace(/\s+/g, " ").trim();
  let heard: string;
  if (!sent || c.heardChars === 0) heard = "before any of it was heard";
  else if (c.heardChars === undefined) heard = `after some of it was said (it went out up to: "${sent.slice(-200)}"); how much they heard is not known`;
  else {
    const part = sent.slice(0, c.heardChars);
    heard = `after they heard about: "${part.length > 200 ? `…${part.slice(-200)}` : part}"`;
  }
  return `[System: your previous answer was cut off (${WHY[c.why]}) ${heard}. The rest was not heard: don't assume they know it.]`;
}

// ---------------------------------------------------------------------------------------------- empty answers

/** What the assistant is told when its answer was empty */
export const EMPTY_RETRY_NOTE =
  "[System: your answer was empty, so nothing was said. Answer now, in a few words (or ask what they meant).]";

/** Said when the answer stays empty (the request's empty_message replaces it) */
export const EMPTY_FALLBACK = "Sorry, I lost my train of thought there. Could you say that again?";

// ---------------------------------------------------------------------------------------------- interruptions

export interface Interruption {
  who?: string;
  text: string;
  heard_part?: string;
  at: number;
}

/** Interruption notes (a turn detection service's), one per session: the next request in that session gets it */
export class InterruptionNotes {
  private notes = new Map<string, Interruption>();

  set(key: string, n: Interruption): void {
    this.notes.set(key, n);
  }

  /** The note for this session if it is recent enough (taken: it goes in front of one prompt only) */
  take(key: string, maxAgeMs: number, now = Date.now()): Interruption | undefined {
    const n = this.notes.get(key);
    this.notes.delete(key);
    return n && now - n.at <= maxAgeMs ? n : undefined;
  }

  peek(key: string, maxAgeMs: number, now = Date.now()): Interruption | undefined {
    const n = this.notes.get(key);
    return n && now - n.at <= maxAgeMs ? n : undefined;
  }

  get size(): number {
    return this.notes.size;
  }
}
