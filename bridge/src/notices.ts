/**
 * Notices: what the assistant says by itself (a wake-up, a finished background task, a hamster, a prompt run from
 * outside, a message passed on to someone), published on /v1/events with what Home Assistant needs to get it to the right
 * person: the conversation, who it was with, how long it has been quiet, and a conversation id that opens it again.
 *
 * Messages passed on (send_message): the receiver gets a new conversation; what the assistant passed on, from whom,
 * is kept here until the receiver answers in it, and goes in front of that first answer.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type NoticeKind = "wakeup" | "task" | "hamster" | "prompt" | "message";

export interface Notice {
  t: "notice";
  kind: NoticeKind;
  /** what the assistant says, fit to be spoken */
  text: string;
  /** the same as written (Markdown, links), when it differs: for pages and notifications */
  display?: string;
  /** the conversation it belongs to (Home Assistant's id), if any */
  conversation_id?: string;
  /** the thread it belongs to (the voice layer's conversation: a reply continues it) */
  thread?: string;
  /** what it says asks for a reply (the decision model's verdict): speak it with start_conversation and listen */
  expects_answer?: boolean;
  /** an id that continues the same pi session when Home Assistant gets it again (see openableId) */
  open_conversation_id?: string;
  session_key?: string;
  session_id?: string;
  satellite_id?: string | null;
  device_id?: string | null;
  /** who the conversation was with (a Home Assistant user's name or a voice's name), if known */
  person?: string;
  /** for a message: who it is for, and who asked for it */
  to?: string;
  from?: string;
  /** seconds since the conversation last had a request */
  quiet_s?: number;
  /** a prompt run from outside: its title, its text (not when it came from a file), and who started it */
  title?: string;
  prompt?: string;
  started_by?: "person" | "self";
  /** wake-up: its id and note; hamster: its job id and type */
  ref?: string;
  note?: string;
}

/** Home Assistant's conversation ids are ULIDs; an expired ULID passed back starts a new conversation there */
export function isUlid(id: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id);
}

/**
 * An id Home Assistant keeps as it is (not a ULID) for this conversation: its own id when that isn't a ULID (the
 * Kattio page picks its own), else one derived from it. The bridge maps it to the same pi session file.
 */
export function openableId(conversationId: string): string {
  return isUlid(conversationId) ? `pi-${conversationId}` : conversationId;
}

/** A new conversation's id (a message passed on, or a session of its own made openable): never a ULID */
export function newConversationId(kind = "msg"): string {
  return `pi-${kind}-${randomUUID()}`;
}

export function quietSeconds(since: number | undefined, now = Date.now()): number | undefined {
  return since === undefined ? undefined : Math.max(0, Math.round((now - since) / 1000));
}

/** The person a request is from: the Home Assistant user, else a voice known by name, else who it was before */
export function personOf(user: string | undefined | null, voiceName: string | undefined, before?: string): string | undefined {
  if (user && user.trim()) return user.trim();
  if (voiceName && voiceName !== "?" && voiceName.trim()) return voiceName.trim();
  return before;
}

export interface PassedOn {
  to: string;
  from?: string;
  text: string;
  created: number;
}

/** Messages passed on, by conversation id, until the receiver answers (kept 30 days, at most 100) */
export class MessageStore {
  static readonly KEEP_MS = 30 * 24 * 3600_000;
  static readonly MAX = 100;
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private read(): Record<string, PassedOn> {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return data && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  }

  private write(items: Record<string, PassedOn>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(items, null, 1));
  }

  add(conversationId: string, m: PassedOn, now = Date.now()): void {
    const items = Object.entries(this.read()).filter(([, v]) => now - v.created < MessageStore.KEEP_MS);
    items.push([conversationId, m]);
    this.write(Object.fromEntries(items.slice(-MessageStore.MAX)));
  }

  /** The message passed on in this conversation, removed (the receiver answers now) */
  take(conversationId: string): PassedOn | undefined {
    const items = this.read();
    const m = items[conversationId];
    if (!m) return undefined;
    delete items[conversationId];
    this.write(items);
    return m;
  }
}

/** What goes in front of the receiver's first answer in the conversation of a message passed on */
export function passedOnNote(m: PassedOn, when: string): string {
  return (
    `[This conversation started with a message you passed on${m.from ? ` from ${m.from}` : ""} to ${m.to} ` +
    `(${when}). You sent ${m.to}: "${m.text}". ${m.to} now answers you here; you can pass an answer back with ` +
    `send_message.]`
  );
}
