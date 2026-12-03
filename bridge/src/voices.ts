/**
 * Who is speaking. A speech-to-text with speaker recognition names who said what:
 *
 *   [Anders] tænd lyset i stuen [unknown voice 3f2a] og nu til vejret
 *
 * The voice that starts the turn (the one that said the wake word) is the speaker. Later stretches by voices
 * nobody knows are dropped: that is the TV, the radio, or someone in the background. Known voices stay, they
 * may be part of the conversation. When the speaker's own voice is unknown, the assistant asks who is speaking
 * (once, and again only after a while: PI_BRIDGE_VOICE_ASK_AGAIN_DAYS) and remembers the answer with the
 * voice_learn tool, which names the voice in the speaker recognition service. A voice that stays unnamed (a guest)
 * is still recognised later: the assistant is told it has heard it before.
 *
 * The labels: "[Name] " for a known voice, "[unknown voice <4 hex>] " for one that is not (the id stays the same
 * for that voice for a while). The speaker recognition service's API (any service with it works; wygate has it):
 *   GET  speakers                          {known: [{name, count}], recent: [{id, count, first_seen, last_seen,
 *                                          asked}]} (times in epoch seconds; asked: when the assistant asked)
 *   POST speakers/learn   {voice, name}    name an unknown voice (or add to a known one)
 *   POST speakers/asked   {voice}          the assistant asked who it is (optional: else kept in memory here)
 *   POST speakers/forget  {name}           a known voice by name, or an unknown one by its id
 * with an optional bearer token.
 */

export interface VoicePart {
  /** the name for a known voice */
  name?: string;
  /** the id of an unknown voice ("3f2a") */
  id?: string;
  /** an unknown voice without an id ("[unknown voice] ...": a turn service's early text), never a name */
  unknown?: boolean;
  text: string;
}

const LABEL = /\[(?:unknown voice(?: ([0-9a-f]{4}))?|([^\]\[]{1,40}))\]\s*/gi;

/** The labelled parts of a transcript; undefined when the text has no labels at its start */
export function parseLabels(text: string): VoicePart[] | undefined {
  const s = text.trim();
  if (!s.startsWith("[")) return undefined;
  const parts: VoicePart[] = [];
  const marks = [...s.matchAll(LABEL)];
  if (!marks.length || marks[0].index !== 0) return undefined;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const from = m.index! + m[0].length;
    const to = i + 1 < marks.length ? marks[i + 1].index! : s.length;
    const said = s.slice(from, to).trim();
    if (!said) continue;
    if (m[1]) parts.push({ id: m[1].toLowerCase(), text: said });
    else if (m[2] === undefined) parts.push({ unknown: true, text: said });
    else parts.push({ name: m[2].trim(), text: said });
  }
  return parts.length ? parts : undefined;
}

/** The words only, without the labels */
export function stripLabels(text: string): string {
  const parts = parseLabels(text);
  return parts ? parts.map((p) => p.text).join(" ") : text;
}

export const voiceLabel = (p: VoicePart) => (p.name ? p.name : p.id ? `unknown voice ${p.id}` : "unknown voice");

const sameVoice = (a: VoicePart, b: VoicePart) => (a.name ? a.name === b.name : !b.name && a.id === b.id);

/**
 * The voice label a transcript starts with, for comparing two texts of the same audio ("anders", "unknown voice
 * 3f2a", "unknown voice" without an id, "" for none)
 */
export function firstVoice(text: string): VoicePart | undefined {
  return parseLabels(text)?.[0];
}

/** Two first labels are the same voice: the same name, or both unknown (an id-less label matches any unknown id) */
export function sameFirstVoice(a: string, b: string): boolean {
  const x = firstVoice(a);
  const y = firstVoice(b);
  if (!x || !y) return !x && !y;
  if (x.name || y.name) return (x.name ?? "").toLowerCase() === (y.name ?? "").toLowerCase();
  return !x.id || !y.id || x.id === y.id;
}

export interface Filtered {
  text: string;
  /** who started the turn */
  speaker?: VoicePart;
  /** what was left out (later unknown voices) */
  dropped: VoicePart[];
}

/** Keep the speaker (the first voice) and known voices; drop later stretches by other unknown voices */
export function filterVoices(text: string): Filtered {
  const parts = parseLabels(text);
  if (!parts) return { text, dropped: [] };
  const speaker = parts[0];
  const kept: VoicePart[] = [];
  const dropped: VoicePart[] = [];
  for (const p of parts) {
    if (sameVoice(p, speaker) || p.name) {
      const last = kept[kept.length - 1];
      if (last && sameVoice(last, p)) last.text = `${last.text} ${p.text}`;
      else kept.push({ ...p });
    } else dropped.push(p);
  }
  return { text: kept.map((p) => `[${voiceLabel(p)}] ${p.text}`).join(" "), speaker, dropped };
}

/** Whose voice starts the text: one the assistant knows by name, an unknown one, or no labels (no speaker recognition) */
export function speakerKind(text: string): "known" | "unknown" | undefined {
  const first = parseLabels(text)?.[0];
  if (first?.unknown) return "unknown";
  if (!first || first.name === "?") return undefined;
  return first.name ? "known" : "unknown";
}

export interface UnknownVoice {
  id: string;
  /** how many stretches of speech were matched to it */
  count?: number;
  /** epoch seconds */
  first_seen?: number;
  last_seen?: number;
  /** when the assistant last asked who it is (epoch seconds) */
  asked?: number | null;
}

export interface AskDecision {
  ask: boolean;
  /** what the speaker recognition service knows about the voice */
  voice?: UnknownVoice;
  /** when it was asked before (ms), if it was */
  askedBefore?: number;
}

/**
 * Whether to ask an unknown voice who it is: never asked, or asked longer than askAgainMs ago. When it was asked is
 * kept by the speaker recognition service (POST speakers/asked), so it lasts as long as the voice is remembered
 * there; a service without that route: in memory here (until the bridge restarts).
 */
export class VoiceAsker {
  private local = new Map<string, number>();
  private readonly client: Pick<VoiceIndexClient, "list" | "asked">;
  private readonly askAgain: () => number;

  /** askAgainMs: a number, or read at each decision (tuning voice.ask_again_d) */
  constructor(client: Pick<VoiceIndexClient, "list" | "asked">, askAgainMs: number | (() => number)) {
    this.client = client;
    this.askAgain = typeof askAgainMs === "number" ? () => askAgainMs : askAgainMs;
  }

  /** `always`: ask now whatever happened before (they started the conversation: see unknownSpeakerNote) */
  async decide(id: string, now = Date.now(), always = false): Promise<AskDecision> {
    let voice: UnknownVoice | undefined;
    try {
      voice = (await this.client.list()).recent.find((v) => v.id === id);
    } catch {
      // the service is unreachable: decide from memory
    }
    const stored = voice?.asked ? voice.asked * 1000 : undefined;
    const askedBefore = Math.max(stored ?? -Infinity, this.local.get(id) ?? -Infinity);
    const before = Number.isFinite(askedBefore) ? askedBefore : undefined;
    const ask = always || before === undefined || now - before >= this.askAgain();
    if (ask) {
      this.local.set(id, now);
      await this.client.asked(id).catch(() => undefined);
    }
    return { ask, voice, askedBefore: before };
  }
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The note in front of the user's words when the speaker's voice is unknown */
export function unknownSpeakerNote(
  id: string,
  d: boolean | AskDecision,
  now = Date.now(),
  playing?: string,
  opening = false,
): string {
  if (opening) {
    // the wake word or the talk button: this was said to the assistant, whoever it is (often someone it knows, on
    // another microphone): ask, and the voice is learned
    return (
      `[System: this conversation was just started with you (the wake word or the talk button) in a voice you do ` +
      `not know by name (unknown voice ${id}), so it was said to you. Do not assume or guess who it is, also not ` +
      `from your notes or memory. Your whole reply is one short question: who is speaking? Do not answer or do what ` +
      `they asked yet. When they tell you their name, remember it with voice_learn (voice "${id}") and then do what ` +
      `they asked. Only if they are a guest or would rather not say, carry on without a name.]`
    );
  }
  const decision: AskDecision = typeof d === "boolean" ? { ask: d } : d;
  const v = decision.voice;
  // heard before this conversation: more than a few stretches, first more than an hour ago
  const known = v?.first_seen && now - v.first_seen * 1000 > 3600_000 && (v.count ?? 1) > 1;
  const heard = known
    ? ` You have heard this voice before (first on ${day(v!.first_seen! * 1000)}, ${v!.count} times), but never ` +
      "learned whose it is."
    : "";
  const askedNote = decision.askedBefore ? ` You asked who it was on ${day(decision.askedBefore)}.` : "";
  // an unknown voice is as likely the TV as a guest: first decide whether it talks to you at all
  const notForYou =
    " It may well be the TV, the radio or someone talking to somebody else: first decide whether this was said " +
    "to you. If it was not, call not_for_me (with a short offhand remark, or none to stay quiet) and say nothing " +
    "else; do not answer it, look anything up or ask who it is.";
  const media = playing ? ` ${playing}` : "";
  if (decision.ask) {
    return (
      `[System: the voice speaking (unknown voice ${id}) is not one you know by name.${heard}${askedNote}${media}${notForYou} ` +
      `If it was said to you, ask who is speaking before anything else, in a few words. When they tell you, ` +
      `remember it with voice_learn (voice "${id}"), then do what they asked. If they are a guest or would rather ` +
      `not say, just carry on.]`
    );
  }
  return (
    `[System: unknown voice ${id}.${heard}${askedNote}${media}${notForYou} Do not ask who it is again. If they tell you ` +
    `who they are, remember it with voice_learn (voice "${id}").]`
  );
}

/** The note when a conversation opens with too little speech to tell voices apart (no name, no id yet) */
export const UNIDENTIFIED_OPENING_NOTE =
  "[System: this conversation was just started with you, and who spoke could not be told from so little speech. Do " +
  "not assume or guess who it is, also not from your notes or memory. Your whole reply is one short question: who is " +
  "speaking? Ask them to answer in a full sentence, so their voice can be recognised. Do not answer or do what they " +
  "asked until you know. Their answer carries a voice id: remember it with voice_learn, then do what they asked.]";

/** How many replies after asking for a name still get the reminder (then it is let be) */
export const NAME_TRIES = 3;

/** The note on what an asked, still unnamed voice says next */
export function awaitingNameNote(id: string): string {
  const learn = id ? `voice_learn (voice "${id}")` : "voice_learn with the voice id from their label";
  return (
    "[System: you asked who is speaking and this voice has not been remembered yet. These words are probably the " +
    `answer. If they give a name, first call ${learn}, then do what they asked before. If you cannot make out a ` +
    "name, ask for it again in one short question and do nothing else. Never make up or assume a name. Only if they " +
    "decline or say they are a guest, carry on without one.]"
  );
}

/** The tool text about labels, for the assistant */
export const LABELS_EXPLAINED =
  "What you hear is labelled with who said it: [Name] for a voice you know, [unknown voice 3f2a] for one you " +
  "do not. Background voices nobody knows (TV, radio) are already left out, except when such a voice is all you " +
  "heard: then it is often the TV. Speaker recognition also misses now and then, so a voice you know can come " +
  "labelled unknown.";

/** The speaker recognition service (see the top of this file) */
export class VoiceIndexClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private cached?: { at: number; data: any };

  constructor(baseUrl: string, token?: string) {
    this.baseUrl = baseUrl;
    this.token = token;
  }

  private async call(path: string, body?: unknown): Promise<any> {
    const res = await fetch(new URL(path, this.baseUrl.replace(/\/?$/, "/")), {
      method: body ? "POST" : "GET",
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `HTTP ${res.status}`);
    return data;
  }

  learn(voice: string, name: string): Promise<{ name: string; count: number }> {
    this.cached = undefined;
    return this.call("speakers/learn", { voice, name });
  }

  forget(name: string): Promise<unknown> {
    this.cached = undefined;
    return this.call("speakers/forget", { name });
  }

  /** The listing, cached for a few seconds (it is read on every turn by an unknown voice) */
  async list(): Promise<{ known: { name: string; count: number }[]; recent: UnknownVoice[] }> {
    if (this.cached && Date.now() - this.cached.at < 5000) return this.cached.data;
    const data = await this.call("speakers");
    this.cached = { at: Date.now(), data };
    return data;
  }

  asked(voice: string): Promise<UnknownVoice> {
    this.cached = undefined;
    return this.call("speakers/asked", { voice });
  }
}

/**
 * Whether an unknown speaker gets the note about a stranger (maybe the TV) in the middle of a conversation. Not
 * when the turn service says it is the conversation's speaker (`hint`), nor when this voice already spoke as the
 * speaker in this conversation (it opened it, or was answered as such): then it is the person the assistant is
 * talking with, whose voice the labeller missed or never knew.
 */
export function strangerInConversation(o: {
  id?: string;
  opening: boolean;
  /** voices (ids) that spoke as the conversation's speaker so far */
  speakers: ReadonlySet<string>;
  /** the turn service attributes these words to the conversation's speaker */
  hint?: boolean;
}): boolean {
  if (!o.id || o.opening || o.hint) return false;
  return !o.speakers.has(o.id);
}

/** The unknown voice ids in a transcript (every stretch, also those left out) */
export function voiceIds(text: string): string[] {
  return [...new Set((parseLabels(text) ?? []).map((p) => p.id).filter((id): id is string => !!id))];
}

/** The ids voice_learn is asked to name ("3f2a", "unknown voice 3f2a", "3f2a, 8536", a list) */
export function requestedIds(voice: unknown): string[] {
  const items = Array.isArray(voice) ? voice.map(String) : String(voice ?? "").split(/[,;]|\band\b/);
  return [...new Set(items.map((v) => v.trim().toLowerCase().replace(/^\[?unknown voice\s*/, "").replace(/\]$/, "").trim()).filter(Boolean))];
}

export interface LearnOutcome {
  voice: string;
  ok: boolean;
  /** why not (not heard in this conversation, does not sound like them, the service failed) */
  why?: string;
  name?: string;
}

/** What voice_learn says, exactly what was remembered and what was not */
export function learnReport(name: string, outcomes: LearnOutcome[]): string {
  const ok = outcomes.filter((o) => o.ok);
  const not = outcomes.filter((o) => !o.ok);
  const lines: string[] = [];
  if (ok.length) lines.push(`Remembered as ${ok[0].name ?? name}: ${ok.map((o) => `voice ${o.voice}`).join(", ")}.`);
  if (not.length) lines.push(`Not remembered: ${not.map((o) => `voice ${o.voice} (${o.why ?? "failed"})`).join("; ")}.`);
  lines.push(
    ok.length && !not.length
      ? "Say so briefly if it fits."
      : ok.length
        ? "Tell them exactly which were remembered and which were not; never say more was remembered than this."
        : "Nothing was remembered: tell them so, and never say that you remembered their voice.",
  );
  return lines.join(" ");
}

/**
 * The note in front of the words when a new wake word continued someone's conversation but the voice was not
 * recognised: it may be them, or someone else. The next answer's voice decides (the voice layer), so ask briefly.
 */
export function voiceCheckNote(expected: string): string {
  return (
    `[System: this goes on from your conversation with ${expected} a moment ago, but the voice was not recognised ` +
    `this time. If it is clearly ${expected} going on, answer, and ask in a few words whether it's still them ` +
    `(e.g. "is that still you, ${expected}?"); if you can't tell what they want, ask them to say it again. Don't ` +
    `bring up anything private from the conversation before you know it's them.]`
  );
}
