/**
 * pi va-bridge: exposes pi (the coding agent harness) to Home Assistant over HTTP.
 * Runs inside pi (extension.ts, /va-bridge start) or as a stand-alone service (cli.ts).
 *
 *   GET  /v1/health                 -> bridge/pi info
 *   POST /v1/turn                   -> run one conversation turn, streams NDJSON events back
 *   POST /v1/abort                  -> abort whatever a session is doing
 *   POST /v1/prompt                 -> run a prompt in a new conversation in the background (runprompt.ts)
 *   GET  /v1/tasks/<task_id>        -> status of a background task (running / done / failed)
 *   GET  /v1/events?since=<id>      -> long-lived NDJSON stream of background task results
 *   POST /v1/decide                 -> the decision model: {question, context, text, readings?} -> {p} / {readings}
 *   GET/POST /v1/tuning             -> the conversation tuning in effect / a new one (tuning.ts)
 *   GET  /v1/trace?since=<seq>      -> the bridge's trace events (trace.ts)
 *
 * Each conversation (the request's thread, `session_key = thread:<id>`) maps to a real pi session that is saved
 * to disk like any other pi session, so a conversation can be picked up later with `pi -r`.
 *
 * Everything that makes the agent answer in a session goes through the session's lane (lane.ts), one after the
 * other: a user's turn, a turn of its own (a hamster's report, a prompt run), a wake-up, an early answer.
 *
 * Turns have a time budget. When the agent is still busy (tools, research, coding) after the budget,
 * the turn is "detached": Home Assistant gets a short acknowledgement right away, the agent keeps
 * working, and the final answer is published on /v1/events so Home Assistant can announce it.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createBashToolDefinition,
  getAgentDir,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
  VERSION as PI_VERSION,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Api, ClassifierAnswer, ClassifierApi, ClassifierContext, ClassifierModel, Model } from "@earendil-works/pi-ai";
import { hideSecrets, type BridgeConfig } from "./config.ts";
import { ensureRouterModel, llamaRouter, routerModelId } from "./llama.ts";
import { buildAssistantSection, loadAssistantPrompt, withToolsSection } from "./prompt.ts";
import {
  classifierContext,
  cleanRemark,
  describeMedia,
  isQuiet,
  QUIET,
  parseVerdict,
  remarkMessage,
  remarkPrompt,
  screenMessage,
  screenPrompt,
  withScreenContext,
  interruptionNote,
} from "./screen.ts";
import type { MediaNow, ScreenInput, ScreenPrevious, ScreenStage, ScreenVerdict } from "./screen.ts";
import { SpeechFilter, toSpeech } from "./speech.ts";
import { dayLabel, hhmm, hostTimeZone, parseWhen, validTimeZone } from "./clock.ts";
import {
  cleanNote,
  contextBlock,
  readNote,
  summaryMessage,
  summaryPrompt,
  timePrefix,
  transcript,
  userNote,
  writeNote,
} from "./memory.ts";
import { describeWakeup, sessionOf, wakeupSessionKey, WakeupStore } from "./wakeups.ts";
import { MessageStore, newConversationId, openableId, passedOnNote, personOf, quietSeconds } from "./notices.ts";
import type { Notice } from "./notices.ts";
import { promptText, saysNothing, wrapPrompt } from "./runprompt.ts";
import type { RunPromptRequest } from "./runprompt.ts";
import type { Wakeup } from "./wakeups.ts";
import { TurnTiming, timingLine } from "./timing.ts";
import { hamsterLogLine, isDetail } from "./hamstertrace.ts";
import { guardedShell, memoryGuard, shouldDetach, waitingNote } from "./guards.ts";
import type { HamsterTraceEvent } from "./hamstertrace.ts";
import { Gate, sameRequest } from "./speculation.ts";
import type { VoicePart } from "./voices.ts";
import {
  filterVoices,
  LABELS_EXPLAINED,
  learnReport,
  requestedIds,
  sameFirstVoice,
  speakerKind,
  strangerInConversation,
  unknownSpeakerNote,
  UNIDENTIFIED_OPENING_NOTE,
  awaitingNameNote,
  NAME_TRIES,
  voiceCheckNote,
  voiceIds,
  VoiceAsker,
  VoiceIndexClient,
} from "./voices.ts";
import type { LearnOutcome } from "./voices.ts";
import * as history from "./history.ts";
import { ConversationFiles } from "./resume.ts";
import { configDefaults, Tuning } from "./tuning.ts";
import { TraceLog } from "./trace.ts";
import { Lane } from "./lane.ts";
import type { Release } from "./lane.ts";
import {
  clearlyAhead,
  decisionContext,
  describeReadings,
  expectsAnswerFallback,
  parseDecide,
  readDecision,
  STOP_CONTROL,
} from "./decide.ts";
import type { Control, DecideRequest, DecideResult, Question, Reading, StopReading } from "./decide.ts";
import {
  answerSince,
  countsAsConversation,
  cutOffNote,
  dispatchedJob,
  EMPTY_FALLBACK,
  EMPTY_RETRY_NOTE,
  failureOf,
  heardAll,
  heardChars,
  InterruptionNotes,
  isWorkKey,
  sessionKeyOf,
  threadOf,
  toolsSince,
} from "./turns.ts";
import type { CutOff, CutWhy } from "./turns.ts";

/** The session the startup warm-up runs in (the language of the last real turn: see rememberForWarmup) */
const WARMUP_KEY = "__warmup__";
const WAKEUP_TOOLS = ["wakeup_set", "wakeup_list", "wakeup_cancel"];
const VOICE_TOOLS = ["voice_learn", "voice_forget", "voice_list"];
const HISTORY_TOOLS = ["conversation_search", "conversation_read", "conversation_delete"];
const LISTEN_TOOLS = ["not_for_me"];
const MESSAGE_TOOLS = ["send_message"];
const DECIDE_TOOLS = ["weigh_readings"];
/**
 * After pi stops an answer, the model server only notices the closed connection a moment later (llama.cpp: about
 * 10 ms). A new request sent before that finds the conversation's slot still busy and goes to another one, which
 * has none of the conversation cached: the whole prompt is read again (15 s for 10k tokens on a local model).
 * The default of tuning answer.abort_settle_ms.
 */
export const ABORT_SETTLE_MS = 150;
/** The stop-meaning reading must be at least this probable (and clearly ahead) to act on it */
/** pi's saved conversations (session files, one folder per working directory) */
const sessionsDir = () => path.join(getAgentDir(), "sessions");
const warmupFile = () => path.join(getAgentDir(), "va-bridge-warmup.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * pi's built-in extensions (llama.cpp provider, mcp, tool-search, ...). The pi CLI loads them into every
 * session, but the SDK does not export them, so load them from pi's own files. Settings that disable a
 * built-in ("-builtin:llama.cpp") still apply. Empty if a pi version moves them.
 */
let builtins: Promise<InlineExtension[]> | undefined;
function builtInExtensions(log: Logger): Promise<InlineExtension[]> {
  builtins ??= (async () => {
    try {
      const url = new URL("./extensions/index.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
      const mod = (await import(url.href)) as { builtInExtensions?: InlineExtension[] };
      return mod.builtInExtensions ?? [];
    } catch (err) {
      log.error("could not load pi's built-in extensions (llama.cpp provider, mcp, ...)", err);
      return [];
    }
  })();
  return builtins;
}

export const BRIDGE_VERSION = "0.11.1";

export interface Logger {
  info(msg: string): void;
  error(msg: string, err?: unknown): void;
}

/** Every line with its time (to the millisecond, UTC), so a trace can be followed and timed */
const stamp = () => new Date().toISOString();
export const consoleLogger: Logger = {
  info: (m) => console.log(`${stamp()} [pi-bridge] ${m}`),
  error: (m, e) => console.error(`${stamp()} [pi-bridge] ${m}`, e ?? ""),
};

// ---------------------------------------------------------------------------------------------- events

interface BridgeEvent {
  id?: number;
  t: string;
  [k: string]: unknown;
}

class EventLog {
  private events: BridgeEvent[] = [];
  private nextId = 1;
  /** each listener, and whether it wants the details (hamster steps) */
  private listeners = new Map<http.ServerResponse, boolean>();

  get lastId(): number {
    return this.nextId - 1;
  }

  /** A detail (a hamster's step) has no id and is not kept: only listeners that asked for details get it, live */
  publish(ev: BridgeEvent, detail = false): void {
    if (!detail) {
      ev.id = this.nextId++;
      this.events.push(ev);
      if (this.events.length > 200) this.events.shift();
    }
    const line = `${JSON.stringify(ev)}\n`;
    for (const [l, wantsDetail] of this.listeners) if (!detail || wantsDetail) l.write(line);
  }

  attach(res: http.ServerResponse, since: number, detail = false): void {
    for (const ev of this.events) if ((ev.id ?? 0) > since) res.write(`${JSON.stringify(ev)}\n`);
    this.listeners.set(res, detail);
    const ping = setInterval(() => res.write(`${JSON.stringify({ t: "ping", last_id: this.lastId })}\n`), 15_000);
    res.on("close", () => {
      clearInterval(ping);
      this.listeners.delete(res);
    });
  }
}

// -------------------------------------------------------------------------------------------- sessions

interface TurnRequest {
  /** set by the server, never by the client: the address the request came from */
  from?: string;
  /** the session: `thread:<id>` from the voice layer (I4), or `conversation:<id>` / `device:<id>` */
  session_key?: string;
  /** the voice layer's thread (one conversation as the person experiences it); the key when session_key is unset */
  thread?: string;
  text?: string;
  language?: string;
  conversation_id?: string;
  device_id?: string | null;
  satellite_id?: string | null;
  /** the voice device for the trace (satellite_id when unset) */
  satellite?: string | null;
  instructions?: string;
  budget_s?: number;
  reset_after_s?: number;
  cwd?: string;
  detach_message?: string;
  busy_message?: string;
  /** said when the answer stays empty (answer.empty_retries) */
  empty_message?: string;
  /** Home Assistant's time zone, e.g. "Europe/Copenhagen" */
  time_zone?: string;
  /** judge first whether the text was meant for the assistant at all (see screen.ts) */
  screen?: ScreenStage;
  /** stage "retry": what was heard after the wake word and the remark made about it */
  screen_previous?: ScreenPrevious;
  /** what the media players play now (Home Assistant; for voice devices): tells the TV from a person */
  media?: MediaNow[];
  /** the Home Assistant user who sent it (typed or said in the Home Assistant app or a page); none from voice devices */
  user?: { name?: string } | null;
  /** the speaker went on right after the end of the turn (I6): this continues the request before */
  continuation?: boolean;
  /** the turn service attributes the words to the conversation's speaker (an unknown label is them, not a stranger) */
  same_speaker?: boolean;
  /** said while the assistant was talking (its voice was ducked): what it meant is decided (stop_meaning, I7) */
  while_speaking?: boolean;
  /** a new wake word continued this person's conversation, but the voice was not recognised: check who it is */
  voice_check?: { expected?: string };
  /** trace ids from the voice device */
  box_session?: string;
  turn?: number;
}

interface Run {
  taskId: string;
  writer?: http.ServerResponse;
  filter: SpeechFilter;
  detached: boolean;
  lastTextAt: number;
  /** raw text of the last finished assistant message */
  lastAssistant: string;
  spokeSomething: boolean;
  timing: TurnTiming;
  /** stopped for running longer than answer.task_timeout_min */
  timedOut?: boolean;
  meta: { conversation_id?: string; device_id?: string | null; satellite_id?: string | null };
  /** an early answer (POST /v1/prepare): what it says waits here until a request adopts it */
  buffer?: string[];
  /** ... and its tool calls wait for this */
  gate?: Gate;
  /** pi called not_for_me: what it heard was not said to it (the remark to make, "" for none) */
  notForMe?: string;
  /**
   * An unknown voice (maybe the TV): what pi says is held here until it has decided whether that was said to it,
   * so its thinking aloud before not_for_me is never spoken (see releaseHold)
   */
  hold?: string[];
  /** Home Assistant dropped the request before the answer was done (the voice device was interrupted): aborting */
  abandoned?: boolean;
  /** tools working right now (a turn goes on in the background only while one does: guards.ts shouldDetach) */
  toolsRunning?: number;
  /** what was sent to be spoken, and when the first of it went out */
  sent: string;
  firstTextAt?: number;
  /** the session's messages before it started: its answer is in the ones after (turns.ts answerSince) */
  startIndex: number;
  /** a turn the assistant takes by itself, or a follow-up answered later: nothing streams to a request */
  own?: boolean;
  /** why it was cut off, and when */
  aborted?: CutWhy;
  cutAt?: number;
}

/** A user's turn, kept for a continuation (I6) */
interface LastTurn {
  run: Run;
  /** what was heard (voice-filtered, labelled) */
  heard: string;
  /** the session's leaf before the turn's user message, and after its answer */
  leafBefore: string | null;
  leafAfter?: string | null;
  running: boolean;
  finishedAt?: number;
}

/** An answer started early (speculation.ts) */
interface Early {
  key: string;
  entry: Entry;
  text: string;
  run: Run;
  /** where the session was before (for the rewind) */
  leafBefore: string | null;
  contextSent: boolean;
  /** a session made for it (the first turn of a conversation) */
  isNew: boolean;
  /** pi is done (an error message, or undefined) */
  done: Promise<string | undefined>;
  at: number;
  timer?: NodeJS.Timeout;
  /** it holds the session's lane: handed to the request that adopts it, else given back */
  release: Release;
}

interface Entry {
  key: string;
  session: AgentSession;
  lastUsed: number;
  /** everything that answers in this session goes through here, one after the other (lane.ts) */
  lane: Lane;
  run?: Run;
  /** user turns answered since the last summary (the memory note: turns.ts countsAsConversation) */
  userTurns: number;
  /** the messages up to here are in the memory note already */
  summarizedUpTo: number;
  summarizedBefore?: boolean;
  /** requests it has had (the first one opens the conversation) */
  requests?: number;
  /** the context block (time, short-term memory) went in front of the first message */
  contextSent: boolean;
  /** when the conversation started, and who it was with (for the summary) */
  started?: number;
  device?: string | null;
  /** the request that created it (language, instructions), for wake-ups set in it and the first message */
  language?: string;
  instructions?: string;
  /** the voice device of the latest request: notices and wake-ups go there (#18) */
  satellite_id?: string | null;
  device_id?: string | null;
  /** the voice that spoke the request being answered (from Home Assistant's transcript) */
  speaking?: VoicePart;
  /** who the conversation is with: the Home Assistant user, else the voice known by name (notices.ts personOf) */
  person?: string;
  /** when the last request came (for notices: how long the conversation has been quiet) */
  lastRequest?: number;
  /** the conversation id that opens this session again (openableId, or a new one for sessions of their own) */
  openId?: string;
  /** the thread (I4) and Home Assistant's latest conversation id */
  thread?: string;
  conversationId?: string;
  /** unknown voice ids heard in this conversation (voice_learn may name them) */
  voiceIds: Set<string>;
  /** unknown voice ids that spoke as the conversation's speaker (no stranger note for them) */
  speakers: Set<string>;
  /** an unknown speaker was asked who they are and has not been named yet ("" = no voice id yet) */
  awaitingName?: { id: string; tries: number };
  /** the answer before was cut off: a note for the next prompt */
  cutOff?: CutOff;
  lastTurn?: LastTurn;
  /** the last answer spoken in it, and when it began (was a request said while it talked?) */
  lastAnswer?: { text: string; firstTextAt?: number };
}

/**
 * pi-memory stamps its section with the second the session started. That made every new conversation's prompt differ
 * there, so the model server read the rest again (about 4 s before the first word). The time is left out.
 */
export function stableMemoryStamp(prompt: string): string {
  return prompt.replace(/\(Snapshot session_start at [\d-]+ [\d:]+\./, "(Snapshot from the start of this conversation.");
}

/** The bridge's record of one turn (trace.ts agent.turn) */
interface TurnTrace {
  session: string;
  /** the address the request came from */
  from?: string;
  session_id?: string;
  new_session?: boolean;
  thread?: string;
  conversation_id?: string;
  satellite?: string;
  box_session?: string;
  turn?: number;
  heard?: string;
  answer?: string;
  notes: string[];
  screen?: { stage: string; p?: number; verdict: string };
  end_p?: number;
  decision_queries: { question: string; p?: number; readings?: Reading[] }[];
  detached?: boolean;
  queued?: boolean;
  empty_retry?: number;
  empty?: boolean;
  aborted?: { why: string; heard_chars?: number };
  control?: Control;
  continuation?: boolean;
  stop_meaning?: string;
  outcome?: string;
  task_id?: string;
}
/** A finished job as the pi-hamsters package hands it over (its documented API) */
interface HamsterJob {
  id: string;
  type: string;
  task: string;
  status: string;
  result?: string;
  error?: string;
  origin?: { sessionId?: string; sessionFile?: string };
  created?: number;
  started?: number;
  finished?: number;
  model?: string;
  reported?: boolean;
}

function toolSummary(name: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  const pick = (a.command ?? a.path ?? a.file_path ?? a.query ?? a.url ?? a.pattern) as string | undefined;
  const detail = pick !== undefined ? String(pick) : JSON.stringify(a);
  return `${name}: ${detail.length > 120 ? `${detail.slice(0, 117)}...` : detail}`;
}

function assistantText(message: { role?: string; content?: unknown }): string {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((c: { type?: string }) => c?.type === "text")
    .map((c: { text?: string }) => c.text ?? "")
    .join("");
}

/** The tool calls in an assistant message, by name */
function toolCalls(message: { role?: string; content?: unknown }): string[] {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter((c: { type?: string }) => c?.type === "toolCall")
    .map((c: { name?: string }) => String(c.name ?? ""));
}

/** Tools pi uses while deciding whether an unknown voice talked to it: what it says stays held around them */
const DECIDING_TOOLS = [...LISTEN_TOOLS, "voice_list"];

/**
 * pi wrote a "listen" tool as text instead of calling it ("not_for_me", "not_for_me with remark"): a line that is
 * only the tool's name, maybe with a few words or arguments after it
 */
function wroteListenTool(text: string): boolean {
  return LISTEN_TOOLS.some((t) => new RegExp(`^[\\s*_\`]*${t}\\b[^\\n]{0,60}$`, "m").test(text));
}

/** A background task as GET /v1/tasks/<id> reports it (finished ones are kept for a while) */
export interface TaskStatus {
  task_id: string;
  session_key: string;
  /** "queued": a request waiting for its busy conversation (shown as running) */
  state: "queued" | "running" | "done" | "failed";
  started: number;
  seconds: number;
  /** the tool pi is running right now, or ran last */
  tool?: string;
  error?: string;
  /** what pi said at the end (done tasks) */
  text?: string;
}

export class Bridge {
  readonly events = new EventLog();
  /** the conversation tuning in effect (POST /v1/tuning) */
  readonly tuning: Tuning;
  /** the bridge's trace events (GET /v1/trace) */
  readonly trace: TraceLog;
  private tasks = new Map<string, TaskStatus>();
  /** startup warm-up: running now / has finished at least once */
  private warming = false;
  private warmedUp = false;
  private entries = new Map<string, Promise<Entry>>();
  private modelRuntime?: ModelRuntime;
  private runtimeReady?: Promise<ModelRuntime>;
  private cfg: BridgeConfig;
  private log: Logger;
  private reaper: NodeJS.Timeout;
  private ticker: NodeJS.Timeout;
  private expirer: NodeJS.Timeout;
  readonly wakeups: WakeupStore;
  /** messages passed on (send_message), until the receiver answers */
  private messages: MessageStore;
  /** listening to the hamsters (pi-hamsters) for finished jobs */
  private hamstersHooked = false;
  /** pi session id -> the key of its conversation (whose hamster it is) */
  private sessionKeys = new Map<string, string>();
  /** jobs whose report is being handed to their conversation right now (still "on its way" there) */
  private reporting = new Set<string>();
  /** an answer started early on a turn detection service's word (POST /v1/prepare) */
  private early?: Early;
  /** interruptions (from a turn detection service), one per session, for its next request */
  private interruptions = new InterruptionNotes();
  /** the speaker recognition service (voice tools), when PI_BRIDGE_SPEAKER_ID_URL is set */
  private voices?: VoiceIndexClient;
  /** which saved session continues which conversation (resume.ts) */
  private conversationFiles: ConversationFiles;
  /** whether to ask an unknown voice who it is (again) */
  private asker?: VoiceAsker;
  /** Home Assistant's time zone from the last turn (remembered across restarts in the warm-up file) */
  private haTimeZone?: string;
  /** what the media players played at the last request (for early answers, which come without it) */
  private lastMedia?: { at: number; media?: MediaNow[] };
  /** summaries are written one after the other: each one builds on the note the last one wrote */
  private summaries: Promise<void> = Promise.resolve();
  /** for tests: answers the decision model's questions instead of a classifier (undefined: none) */
  classifyHook?: (ctx: ClassifierContext) => Promise<Record<string, ClassifierAnswer> | undefined>;
  /** "extension" when running inside pi, "headless" for the stand-alone service */
  mode: string;

  constructor(cfg: BridgeConfig, log: Logger = consoleLogger, mode = "headless") {
    this.cfg = cfg;
    this.log = log;
    this.mode = mode;
    this.tuning = new Tuning(path.join(getAgentDir(), "va-bridge-tuning.json"), configDefaults(cfg));
    this.trace = new TraceLog(path.join(getAgentDir(), "va-bridge-trace"), () => ({
      hash: this.tuning.hash,
      text: this.tuning.flag("trace.text"),
      keepDays: this.tuning.num("trace.keep_d"),
    }));
    this.reaper = setInterval(() => void this.reap(), 15_000);
    this.reaper.unref();
    try {
      const tz = JSON.parse(fs.readFileSync(warmupFile(), "utf8")).time_zone;
      if (validTimeZone(tz)) this.haTimeZone = tz;
    } catch {
      // no turn yet
    }
    this.wakeups = new WakeupStore(path.join(getAgentDir(), "va-bridge-wakeups.json"));
    this.conversationFiles = new ConversationFiles(path.join(getAgentDir(), "va-bridge-conversations.json"));
    this.messages = new MessageStore(path.join(getAgentDir(), "va-bridge-messages.json"));
    if (cfg.speakerIdUrl) {
      this.voices = new VoiceIndexClient(cfg.speakerIdUrl, cfg.speakerIdToken);
      this.asker = new VoiceAsker(this.voices, () => this.tuning.num("voice.ask_again_d") * 86_400_000);
    }
    this.ticker = setInterval(() => void this.tickWakeups(), 15_000);
    this.ticker.unref();
    // saved conversations older than memory.conversations_keep_d go: now, and every hour
    setTimeout(() => void this.expireConversations(), 10_000).unref();
    this.expirer = setInterval(() => void this.expireConversations(), 3600_000);
    this.expirer.unref();
  }

  /** The assistant's time zone: PI_BRIDGE_TIMEZONE, else Home Assistant's, else the host's */
  get tz(): string {
    if (validTimeZone(this.cfg.timezone)) return this.cfg.timezone;
    return this.haTimeZone ?? hostTimeZone();
  }

  get config(): BridgeConfig {
    return this.cfg;
  }

  get sessionCount(): number {
    return this.entries.size;
  }

  /** A new conversation tuning (POST /v1/tuning): in effect at once, and handed on to the hamsters */
  applyTuning(body: unknown): { ok: true; hash: string } {
    const p = this.tuning.apply(body);
    this.tuneHamsters();
    this.log.info(`tuning ${p.hash} in effect`);
    return { ok: true, hash: p.hash };
  }

  /** The hamsters runner takes its own keys (jobs.*) from the same tuning */
  private tuneHamsters(): void {
    const api = (globalThis as Record<symbol, any>)[Symbol.for("pi-hamsters")];
    if (typeof api?.tune !== "function") return;
    try {
      api.tune(this.tuning.current.tuning);
    } catch (err) {
      this.log.error(`the hamsters did not take the tuning: ${(err as Error).message}`);
    }
  }

  /** Stop all sessions (their files stay on disk) */
  async close(): Promise<void> {
    clearInterval(this.reaper);
    clearInterval(this.ticker);
    clearInterval(this.expirer);
    for (const [key, p] of this.entries) {
      const e = await p.catch(() => undefined);
      if (e) {
        if (e.run || e.lane.busy) await e.session.abort().catch(() => {});
        this.dispose(key, e);
      }
    }
    this.entries.clear();
  }

  // ------------------------------------------------------------------------------------------ decision model

  /**
   * The decision model (decide.ts): a question about what someone meant, answered with a probability or a
   * probability per reading. Undefined without a classifier (no TypeSafe key, no PI_BRIDGE_SCREEN_MODEL).
   */
  async decide(req: DecideRequest): Promise<DecideResult | undefined> {
    const plan = decisionContext(req);
    const answers = await this.classify(plan.ctx);
    if (!answers) return undefined;
    return readDecision(req, plan, answers);
  }

  /** Turn detection (for any turn detection service): has the speaker finished? */
  async turnCheck(text: string, silenceMs: number): Promise<number | undefined> {
    const r = await this.decide({ question: "turn_end", text, silence_ms: silenceMs });
    const p = r && "p" in r ? r.p : undefined;
    if (p !== undefined) this.log.info(`turn check: ${p.toFixed(2)} complete: "${text.slice(0, 80)}"`);
    return p;
  }

  /** Turn detection (full duplex): was what someone said while the assistant talked meant as an interruption? */
  async interruptCheck(text: string, assistantSaid: string): Promise<number | undefined> {
    const r = await this.decide({ question: "interruption", text, context: assistantSaid });
    const p = r && "p" in r ? r.p : undefined;
    if (p !== undefined) this.log.info(`interrupt check: ${p.toFixed(2)}: "${text.slice(0, 80)}"`);
    return p;
  }

  /** A voice conversation: does the person want it to end (they stop the device listening after the reply)? */
  async endCheck(text: string, assistantSaid: string): Promise<number | undefined> {
    const r = await this.decide({ question: "end", text, context: assistantSaid });
    const p = r && "p" in r ? r.p : undefined;
    if (p !== undefined) this.log.info(`end check: ${p.toFixed(2)}: "${text.slice(0, 80)}"`);
    return p;
  }

  /** One yes/no question, its p noted in the turn's trace; undefined without a decision model or on failure */
  private async decideP(question: Question, text: string, context: string, tr?: TurnTrace): Promise<number | undefined> {
    try {
      const r = await this.decide({ question, text, context });
      if (r && "p" in r) {
        tr?.decision_queries.push({ question, p: r.p });
        return r.p;
      }
    } catch (err) {
      this.log.error(`decision ${question} failed: ${(err as Error).message}`);
    }
    return undefined;
  }

  /** Readings weighed, noted in the turn's trace; undefined without a decision model or on failure */
  private async decideReadings(question: string, text: string, context: string, readings?: string[], tr?: TurnTrace): Promise<Reading[] | undefined> {
    try {
      const r = await this.decide({ question, text, context, readings });
      if (r && "readings" in r) {
        tr?.decision_queries.push({ question, readings: r.readings });
        return r.readings;
      }
    } catch (err) {
      this.log.error(`decision ${question} failed: ${(err as Error).message}`);
    }
    return undefined;
  }

  /** The classifier's answers (Jev with a TypeSafe key, or PI_BRIDGE_SCREEN_MODEL); undefined without one */
  private async classify(ctx: ClassifierContext, timeoutMs = 3000): Promise<Record<string, ClassifierAnswer> | undefined> {
    if (this.classifyHook) return this.classifyHook(ctx);
    const modelRuntime = await this.runtime();
    const spec = this.cfg.screenModel?.trim();
    const classifier =
      spec && spec.includes("/") && spec !== "text"
        ? await this.screenClassifier(modelRuntime, undefined as never).catch(() => undefined)
        : modelRuntime.hasConfiguredAuth("typesafe")
          ? modelRuntime.getModelOfType("classifier", "typesafe", "jev-latest")
          : undefined;
    if (!classifier) return undefined;
    const r = await modelRuntime.classify(classifier, ctx, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.stopReason !== "stop") throw new Error(r.errorMessage || r.stopReason);
    return r.answers;
  }

  // ------------------------------------------------------------------------------------------ interruptions

  /**
   * An interruption happened (a turn detection service tells): the next request in that conversation gets a note
   * about it. The conversation: the one it names (session_key, thread), else the one on its voice device or with
   * its conversation id, else the one that answered last. Returns the session key, undefined when none fits.
   */
  async noteInterruption(n: {
    who?: string;
    text: string;
    heard_part?: string;
    session_key?: string;
    thread?: string;
    conversation_id?: string;
    satellite_id?: string;
  }): Promise<string | undefined> {
    const key = await this.interruptedKey(n);
    if (!key) {
      this.log.info(`interruption by ${n.who ?? "someone"} not noted: no conversation fits`);
      return undefined;
    }
    this.interruptions.set(key, { who: n.who, text: n.text, heard_part: n.heard_part, at: Date.now() });
    this.log.info(`${key}: interrupted by ${n.who ?? "someone"}: "${n.text.slice(0, 80)}"`);
    return key;
  }

  private async interruptedKey(n: { session_key?: string; thread?: string; conversation_id?: string; satellite_id?: string }): Promise<string | undefined> {
    if (n.session_key?.trim()) return n.session_key.trim();
    if (n.thread?.trim()) return `thread:${n.thread.trim()}`;
    let best: Entry | undefined;
    for (const [key, p] of this.entries) {
      if (isWorkKey(key)) continue;
      const e = await p.catch(() => undefined);
      if (!e) continue;
      const fits = n.satellite_id || n.conversation_id
        ? (!!n.satellite_id && e.satellite_id === n.satellite_id) ||
          (!!n.conversation_id && (e.conversationId === n.conversation_id || key === `conversation:${n.conversation_id}`))
        : true;
      if (!fits) continue;
      // the one answering now, else the one used last
      const score = (x: Entry) => (x.run && !x.run.own ? Number.MAX_SAFE_INTEGER : x.lastUsed);
      if (!best || score(e) > score(best)) best = e;
    }
    return best?.key;
  }

  async health(): Promise<Record<string, unknown>> {
    return {
      ok: true,
      ...(await this.readiness()),
      bridge_version: BRIDGE_VERSION,
      pi_version: PI_VERSION,
      mode: this.mode,
      ...(await this.modelInfo()),
      cwd: this.cfg.cwd,
      time_zone: this.tz,
      assistant_prompt: loadAssistantPrompt(this.cfg.cwd, getAgentDir()).path ?? "built-in",
      sessions: this.entries.size,
      last_event_id: this.events.lastId,
      tuning: this.tuning.hash,
      trace_seq: this.trace.lastSeq,
    };
  }

  /** Which model new sessions get, and whether pi has any usable model (logged in / API key) at all */
  private async modelInfo(): Promise<Record<string, unknown>> {
    let model = this.cfg.model;
    if (!model) {
      try {
        const s = SettingsManager.create(this.cfg.cwd, getAgentDir());
        const [provider, id] = [s.getDefaultProvider(), s.getDefaultModel()];
        model = provider && id ? `${provider}/${id} (pi default)` : "pi default";
      } catch {
        model = "pi default";
      }
    }
    try {
      const available = (await (await this.runtime()).getAvailable()).length;
      return available
        ? { model, models_available: available }
        : { model, models_available: 0, warning: "no models available: log in to a provider in pi (/login) or set an API key" };
    } catch {
      return { model };
    }
  }

  private async runtime(): Promise<ModelRuntime> {
    this.runtimeReady ??= (async () => {
      const modelRuntime = await ModelRuntime.create();
      // Providers that come from extensions (such as pi's built-in llama.cpp, configured with LLAMA_BASE_URL /
      // LLAMA_API_KEY) are registered when extensions load: load them once here so health and model
      // resolution know them before the first session.
      try {
        const services = await createAgentSessionServices({
          cwd: this.cfg.cwd,
          agentDir: getAgentDir(),
          modelRuntime,
          resourceLoaderOptions: { extensionFactories: await builtInExtensions(this.log) },
        });
        for (const d of services.diagnostics) if (d.type === "error") this.log.error(d.message);
        await this.refreshModels(modelRuntime);
      } catch (err) {
        this.log.error("loading model providers failed", err);
      }
      this.modelRuntime = modelRuntime;
      return modelRuntime;
    })();
    return this.runtimeReady;
  }

  /** Fetch model lists from providers that discover them over the network (llama.cpp router, ...) */
  private async refreshModels(modelRuntime: ModelRuntime): Promise<void> {
    const r = await modelRuntime.refresh({ allowNetwork: true, force: true, signal: AbortSignal.timeout(15_000) });
    // One line per distinct problem, not one per provider
    const byMessage = new Map<string, string[]>();
    for (const [provider, err] of r.errors) byMessage.set(err.message, [...(byMessage.get(err.message) ?? []), provider]);
    for (const [message, providers] of byMessage) {
      const who = providers.length > 3 ? `${providers.length} providers` : providers.join(", ");
      this.log.error(`model list (${who}): ${message}`);
    }
  }

  private async resolveModel(modelRuntime: ModelRuntime, spec: string) {
    let r = resolveCliModel({ cliModel: spec, modelRuntime });
    // A llama.cpp router lists only loaded models, and pi's list may be stale: make sure the router has the
    // model loaded (one quick request per new session; throws when the router does not have it)
    const router = llamaRouter();
    if (router && (!r.model || r.model.provider === "llama.cpp")) {
      const done = await ensureRouterModel(router, spec);
      if (done) this.log.info(done);
      else if (r.model && !r.warning) return r;
    } else if (r.model) {
      // pi accepts an unknown "provider/id" as a custom id, with a warning
      if (r.warning) this.log.info(r.warning);
      return r;
    }
    // ... or it was loaded since the last refresh
    await this.refreshModels(modelRuntime);
    r = resolveCliModel({ cliModel: spec, modelRuntime });
    if (r.model) return r;
    const available = (await modelRuntime.getAvailable()).map((m) => `${m.provider}/${m.id}`);
    throw new Error(
      `model "${spec}" not found. ` +
        (available.length
          ? `Available: ${available.slice(0, 15).join(", ")}${available.length > 15 ? ", ..." : ""}`
          : "pi has no usable models: check the provider login / API key (and LLAMA_BASE_URL)."),
    );
  }
  private async create(key: string, req: TurnRequest): Promise<Entry> {
    const cwd = req.cwd ? path.resolve(req.cwd.replace(/^~(?=$|\/)/, os.homedir())) : this.cfg.cwd;
    const agentDir = getAgentDir();
    fs.mkdirSync(cwd, { recursive: true });
    const section = buildAssistantSection(cwd, agentDir);
    // The assistant prompt replaces pi's base prompt (and pi's own SYSTEM.md). pi then leaves out its tools
    // list, so a hidden inline extension puts it back; it runs after your extensions and keeps their edits.
    const modelRuntime = await this.runtime();
    // the wake-up tools need to know the session's device: they get the entry once it exists
    const holder: { entry?: Entry } = {};
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime,
      resourceLoaderOptions: {
        systemPromptOverride: () => section.text,
        extensionFactories: [
          ...(await builtInExtensions(this.log)),
          {
            name: "va-bridge-prompt",
            hidden: true,
            factory: (pi) => {
              pi.on("before_agent_start", (event) => ({
                systemPrompt: stableMemoryStamp(withToolsSection(event.systemPrompt, event.systemPromptOptions)),
              }));
            },
          },
          {
            // pi's own shell, with the assistant's rule in what it reads about it: ask first, every time
            name: "va-bridge-shell",
            hidden: true,
            factory: (pi: any) => pi.registerTool(guardedShell(createBashToolDefinition(cwd))),
          },
          ...(this.cfg.wakeups
            ? [{ name: "va-bridge-wakeups", hidden: true, factory: (pi: any) => this.registerWakeupTools(pi, holder) }]
            : []),
          ...(this.voices
            ? [{ name: "va-bridge-voices", hidden: true, factory: (pi: any) => this.registerVoiceTools(pi, holder) }]
            : []),
          ...(this.cfg.history
            ? [{ name: "va-bridge-history", hidden: true, factory: (pi: any) => this.registerHistoryTools(pi, holder) }]
            : []),
          { name: "va-bridge-listen", hidden: true, factory: (pi: any) => this.registerListenTools(pi, holder) },
          { name: "va-bridge-decide", hidden: true, factory: (pi: any) => this.registerDecideTools(pi, holder) },
          ...(this.cfg.messages
            ? [{ name: "va-bridge-messages", hidden: true, factory: (pi: any) => this.registerMessageTools(pi, holder) }]
            : []),
          {
            // an early answer (POST /v1/prepare) does nothing until a request adopts it: its tool calls wait
            name: "va-bridge-early",
            hidden: true,
            factory: (pi: any) => {
              pi.on("tool_call", async () => {
                const gate = holder.entry?.run?.gate;
                if (gate && !(await gate.opened)) {
                  return { block: true, reason: "this early answer was thrown away", terminate: true };
                }
              });
              // long-term memory is only added to (guards.ts)
              pi.on("tool_call", (ev: { toolName: string; input?: Record<string, unknown> }) => {
                const why = memoryGuard(ev.toolName, ev.input);
                if (!why) return undefined;
                this.log.info(`${holder.entry?.key ?? key}: refused ${ev.toolName}: it would replace the long-term memory`);
                return { block: true, reason: why };
              });
            },
          },
        ],
      },
    });
    for (const d of services.diagnostics) if (d.type === "error") this.log.error(d.message);
    let model;
    let thinkingLevel = this.cfg.thinking as never;
    if (this.cfg.model) {
      const r = await this.resolveModel(modelRuntime, this.cfg.model);
      model = r.model;
      thinkingLevel ??= r.thinkingLevel as never;
    }
    // a conversation the bridge let go of (quiet for a while, or a restart) continues in its saved session
    const resumeFile = ConversationFiles.resumable(key) ? this.conversationFiles.get(key) : undefined;
    // the same session open under another id (notices.ts openableId): let go of it first, never two writers
    if (resumeFile) {
      for (const [other, p] of this.entries) {
        if (other === key) continue;
        const e = await p.catch(() => undefined);
        if (e?.session.sessionFile === resumeFile) {
          if (e.lane.busy) throw new Error("this conversation is busy under another id");
          this.dispose(other, e);
        }
      }
    }
    let sessionManager: SessionManager;
    if (key === WARMUP_KEY) {
      sessionManager = SessionManager.inMemory(cwd); // the warm-up session leaves no history behind
    } else if (resumeFile) {
      try {
        sessionManager = SessionManager.open(resumeFile, undefined, cwd);
      } catch (err) {
        this.log.error(`could not open ${resumeFile} to continue ${key}, starting fresh`, err);
        sessionManager = SessionManager.create(cwd);
      }
    } else {
      sessionManager = SessionManager.create(cwd);
    }
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      // a restricted tool list (PI_BRIDGE_TOOLS) still gets the bridge's own tools
      ...(this.cfg.tools
        ? {
            tools: [
              ...this.cfg.tools,
              ...(this.cfg.wakeups ? WAKEUP_TOOLS : []),
              ...(this.voices ? VOICE_TOOLS : []),
              ...(this.cfg.history ? HISTORY_TOOLS : []),
              ...LISTEN_TOOLS,
              ...DECIDE_TOOLS,
              ...(this.cfg.messages ? MESSAGE_TOOLS : []),
            ],
          }
        : {}),
    });
    await session.bindExtensions({
      mode: "print",
      onError: (err) => this.log.error(`extension error (${err.extensionPath}): ${err.error}`),
    });
    const resumed = !!resumeFile && session.messages.length > 0;
    const sessionFile = session.sessionFile;
    if (sessionFile && key !== WARMUP_KEY) this.conversationFiles.set(key, sessionFile);
    const entry: Entry = {
      key,
      session,
      lastUsed: Date.now(),
      lane: new Lane(),
      userTurns: 0,
      // a continued conversation: what it had is in the memory note already
      summarizedUpTo: resumed ? session.messages.length : 0,
      summarizedBefore: resumed,
      voiceIds: new Set(),
      speakers: new Set(),
      thread: threadOf(key),
      // a continued conversation already had the context block in its first message
      contextSent: resumed,
      language: req.language,
      instructions: req.instructions?.trim() || undefined,
      satellite_id: req.satellite_id,
      device_id: req.device_id,
    };
    holder.entry = entry;
    this.sessionKeys.set(session.sessionId, key);
    if (this.sessionKeys.size > 500) this.sessionKeys.delete(this.sessionKeys.keys().next().value!);
    session.subscribe((event) => this.onEvent(entry, event as never));
    this.log.info(
      `session ${session.sessionId} for ${key}${resumed ? " (continued)" : ""} (cwd ${cwd}, system prompt ${section.path ?? "built-in"})`,
    );
    return entry;
  }

  private async entry(key: string, req: TurnRequest): Promise<Entry> {
    const existing = this.entries.get(key);
    if (existing) {
      const e = await existing.catch(() => undefined);
      const stale = e && !e.lane.busy && req.reset_after_s && Date.now() - e.lastUsed > req.reset_after_s * 1000;
      if (e && !stale) return e;
      if (e) this.dispose(key, e);
      else this.entries.delete(key);
    }
    const p = this.create(key, req);
    this.entries.set(key, p);
    p.then((e) => {
      if (this.entries.get(key) === p) this.settled.set(key, e);
      this.hookHamsters();
    }).catch(() => this.entries.delete(key));
    return p;
  }

  private dispose(key: string, e: Entry): void {
    this.entries.delete(key);
    if (this.settled.get(key) === e) this.settled.delete(key);
    // its extensions hear session_shutdown first: MCP closes its connections
    const runner = (e.session as { extensionRunner?: any }).extensionRunner;
    const shutdown: Promise<unknown> = runner?.hasHandlers?.("session_shutdown")
      ? Promise.race([
          Promise.resolve(runner.emit({ type: "session_shutdown", reason: "quit" })),
          new Promise((r) => setTimeout(r, 5000).unref()),
        ]).catch(() => undefined)
      : Promise.resolve();
    void shutdown.then(() => {
      try {
        e.session.dispose();
      } catch (err) {
        this.log.error("dispose failed", err);
      }
    });
  }

  private async reap(): Promise<void> {
    const limit = this.tuning.num("memory.session_idle_min") * 60_000;
    const quiet = Math.max(0.25, this.tuning.num("memory.summary_after_min")) * 60_000;
    for (const [key, p] of this.entries) {
      const e = await p.catch(() => undefined);
      // never in the middle of anything (a user's turn, an own turn, a wake-up): #19
      if (!e || e.lane.busy || e.run) continue;
      // a conversation that has gone quiet without an end goes into the short-term memory
      if (Date.now() - e.lastUsed > quiet) this.conversationEnded(e, "quiet");
      if (Date.now() - e.lastUsed > limit) this.dispose(key, e);
    }
  }

  /** The text pi gets: the context block in front of a session's first message, the time in front of later ones */
  private decorate(entry: Entry, text: string, notes?: string[]): string {
    const now = new Date();
    if (entry.contextSent || (!this.cfg.memory && !this.cfg.wakeups && !entry.language && !entry.instructions)) {
      if (this.cfg.memory) notes?.push("time");
      return this.cfg.memory ? `${timePrefix(now, this.tz)} ${text}` : text;
    }
    entry.contextSent = true;
    notes?.push("context");
    const block = contextBlock({
      now,
      tz: this.tz,
      note: this.cfg.memory ? readNote(this.cfg.memoryFile) : undefined,
      wakeups: this.cfg.wakeups ? this.wakeups.list().map((w) => describeWakeup(w, this.tz)) : undefined,
      language: entry.language,
      instructions: entry.instructions,
      recentMs: this.tuning.num("memory.recent_talk_min") * 60_000,
    });
    return `${block}

${text}`;
  }

  /**
   * A conversation is over (the person ended it, it was dismissed, or it went quiet): what is new in it goes into
   * the short-term memory. Only conversations someone talked in count (not a job's or an automation's session).
   */
  private conversationEnded(entry: Entry, why: string): void {
    if (!this.cfg.memory || !countsAsConversation(entry.key, entry.userTurns)) return;
    this.log.info(`${entry.key}: conversation over (${why}): into the short-term memory`);
    this.summarize(entry);
  }

  /** Rewrite the short-term memory note with what is new in this conversation (queued: one summary at a time) */
  private summarize(entry: Entry): void {
    const all = entry.session.messages;
    const messages = all.slice(entry.summarizedUpTo);
    const continued = !!entry.summarizedBefore;
    const turns = entry.userTurns;
    entry.summarizedUpTo = all.length;
    entry.summarizedBefore = true;
    entry.userTurns = 0;
    const model = entry.session.model;
    if (!model || !messages.length) return;
    const started = new Date(entry.started ?? entry.lastUsed);
    const device = entry.device ?? undefined;
    this.summaries = this.summaries.then(async () => {
      // not while someone waits for an answer: it would take the model (and its cache) from them
      for (let i = 0; i < 360 && (await this.modelBusy()); i++) await sleep(500);
      const t0 = Date.now();
      try {
        const now = new Date();
        const input = {
          now,
          tz: this.tz,
          keepDays: this.tuning.num("memory.note_keep_d"),
          old: readNote(this.cfg.memoryFile),
          device,
          started,
          transcript: transcript(messages, toolSummary),
          continued,
        };
        const modelRuntime = await this.runtime();
        const msg = await modelRuntime.completeSimple(
          model,
          { systemPrompt: summaryPrompt(input), messages: [{ role: "user", content: summaryMessage(input), timestamp: Date.now() }] },
          { maxTokens: 700, signal: AbortSignal.timeout(90_000) },
        );
        if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage || msg.stopReason);
        const body = cleanNote(msg.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
        if (!body) throw new Error("the summary did not have the expected form");
        writeNote(this.cfg.memoryFile, { at: now, body }, this.tz);
        this.log.info(`${entry.key}: short-term memory updated (${turns} turns, ${messages.length} new messages, ${Date.now() - t0} ms)`);
      } catch (err) {
        this.log.error(`${entry.key}: short-term memory not updated: ${(err as Error).message}`);
      }
    });
  }

  // ------------------------------------------------------------------------------------------ wake-ups

  private registerWakeupTools(pi: any, holder: { entry?: Entry }): void {
    const tz = this.tz;
    const text = (t: string) => ({ content: [{ type: "text", text: t }], details: {} });
    pi.registerTool({
      name: "wakeup_set",
      label: "Set a wake-up",
      description:
        "Wake yourself up later: at that time you speak up by yourself on the voice device you are talking on now, " +
        "e.g. to remind someone of something or to ask how something went. Use it when you are asked to remind or " +
        "wake someone, and now and then by yourself when someone mentions something happening at a certain time " +
        "that you might ask about afterwards. Local time.",
      promptSnippet: "Set a time to speak up by yourself later (reminders, asking how something went)",
      parameters: {
        type: "object",
        properties: {
          when: {
            type: "string",
            description:
              '"YYYY-MM-DD HH:MM", "HH:MM" (the next time it is that time), "thursday 18:30", "tomorrow 06:45", or "in 20 minutes" / "in 2 hours"',
          },
          note: { type: "string", description: "What you want to say or ask then, and to whom (a note for yourself)" },
        },
        required: ["when", "note"],
      },
      execute: async (_id: string, params: { when: string; note: string }) => {
        const now = new Date();
        const at = parseWhen(params.when, now, tz);
        if (!at) return text(`Could not read the time "${params.when}". Use "YYYY-MM-DD HH:MM", "HH:MM" or "in 20 minutes".`);
        if (at.getTime() <= now.getTime()) return text("That time has passed already.");
        const e = holder.entry;
        const w = this.wakeups.add({
          at: at.getTime(),
          note: params.note.trim(),
          satellite_id: e?.run?.meta.satellite_id ?? e?.satellite_id,
          device_id: e?.run?.meta.device_id ?? e?.device_id,
          language: e?.language,
          // the session it was set in, whatever its key (#18)
          session_key: wakeupSessionKey(e?.key),
          person: e?.person,
        });
        this.log.info(`wake-up set for ${describeWakeup(w, tz)}`);
        const where = w.satellite_id || w.device_id ? "on this device" : "as a notification (no voice device here)";
        return text(`Wake-up set: ${dayLabel(at, tz)} at ${hhmm(at, tz)}, ${where}. Id ${w.id}.`);
      },
    });
    pi.registerTool({
      name: "wakeup_list",
      label: "List wake-ups",
      description: "The wake-ups you have set, with their ids.",
      promptSnippet: "List the wake-ups you have set",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        const all = this.wakeups.list();
        return text(all.length ? all.map((w) => describeWakeup(w, tz, true)).join("\n") : "No wake-ups are set.");
      },
    });
    pi.registerTool({
      name: "wakeup_cancel",
      label: "Cancel a wake-up",
      description: "Cancel a wake-up by its id (see wakeup_list).",
      promptSnippet: "Cancel a wake-up",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (_id: string, params: { id: string }) => {
        const w = this.wakeups.cancel(params.id);
        return text(w ? `Cancelled: ${describeWakeup(w, tz)}` : `No wake-up with id ${params.id}.`);
      },
    });
  }

  // ------------------------------------------------------------------------------------------ weigh readings

  /** weigh_readings: the assistant asks the decision model how probable each reading of what was said is */
  private registerDecideTools(pi: any, holder: { entry?: Entry }): void {
    const text = (t: string) => ({ content: [{ type: "text", text: t }], details: {} });
    pi.registerTool({
      name: "weigh_readings",
      label: "Weigh readings",
      description:
        "When what someone said can mean more than one thing (\"stop\": the music, your talking, or the " +
        "conversation; \"turn it off\": which device?), ask how probable each reading is before you act or ask. " +
        "Give their words and two to five readings in plain words. Go with a reading that is clearly ahead; ask " +
        "them which they meant only when none is.",
      promptSnippet: "Weigh the possible readings of what someone said (ask only when none is clearly ahead)",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "What they said" },
          readings: { type: "array", items: { type: "string" }, description: "The possible readings, in plain words" },
        },
        required: ["text", "readings"],
      },
      execute: async (_id: string, p: { text: string; readings: string[] }) => {
        const readings = (Array.isArray(p.readings) ? p.readings : []).map((r) => String(r).trim()).filter(Boolean);
        if (!String(p.text ?? "").trim() || readings.length < 2) return text("Give their words and at least two readings.");
        const e = holder.entry;
        const context = e ? this.lastAnswerText(e) : "";
        const r = await this.decideReadings("readings", String(p.text), context, readings.slice(0, 5));
        return text(r ? describeReadings(r) : "The decision model is not available: decide yourself, and ask if you are unsure.");
      },
    });
  }

  /** The assistant's last answer in a session (the decision model's context) */
  private lastAnswerText(entry: Entry): string {
    const before = [...entry.session.messages].reverse().find((m: any) => m.role === "assistant" && assistantText(m));
    return before ? assistantText(before as never) : "";
  }

  // ------------------------------------------------------------------------------------------ own turns

  /** "[Waiting for: ...]" for this conversation (guards.ts), "" when nothing is on its way */
  private waiting(entry: Entry): string {
    const api = (globalThis as Record<symbol, any>)[Symbol.for("pi-hamsters")];
    let jobs: any[] = [];
    try {
      jobs = typeof api?.list === "function" ? api.list() : [];
    } catch {
      jobs = [];
    }
    return waitingNote(
      jobs,
      [...this.tasks.values()],
      { key: entry.key, sessionId: entry.session.sessionId, sessionFile: entry.session.sessionFile, reporting: this.reporting },
      Date.now(),
    );
  }

  /** The text with what the assistant waits for in front of it */
  private withWaiting(entry: Entry, text: string, notes?: string[]): string {
    const w = this.waiting(entry);
    if (w) notes?.push("waiting");
    return w ? `${w} ${text}` : text;
  }

  /** The text with the note about the answer before that was cut off (#7), once */
  private withCutOff(entry: Entry, text: string, notes?: string[]): string {
    const c = entry.cutOff;
    entry.cutOff = undefined;
    if (!c || heardAll(c)) return text;
    notes?.push("cut-off");
    return `${cutOffNote(c)} ${text}`;
  }

  /** prompt() and wait until pi is done; the error it ended with, if any */
  private async promptIn(entry: Entry, text: string): Promise<string | undefined> {
    try {
      await entry.session.prompt(text, { expandPromptTemplates: false });
      await entry.session.waitForIdle();
    } catch (err) {
      return (err as Error).message;
    }
    return failureOf(entry.session.messages);
  }

  private newRun(o: Partial<Run> & { startIndex: number }): Run {
    return {
      taskId: randomUUID(),
      filter: new SpeechFilter(),
      detached: false,
      lastTextAt: 0,
      lastAssistant: "",
      spokeSomething: false,
      timing: new TurnTiming(),
      meta: {},
      sent: "",
      ...o,
    };
  }

  /**
   * Answer in a session by itself (an own turn, a wake-up, a follow-up answered later): through the session's lane
   * (waiting at most `waitMs`, then it throws), with the prompt made when its turn comes. The answer is taken from
   * its own messages; an empty one is asked for again (answer.empty_retries).
   */
  private async runOwn(
    entry: Entry,
    what: string,
    makePrompt: () => string | Promise<string>,
    opts: { waitMs?: number; taskId?: string; limitMs?: number; onStart?: () => void } = {},
  ): Promise<{ answer: string; tools: string[]; error?: string; run: Run }> {
    const release = await entry.lane.acquire(what, opts.waitMs);
    if (!release) throw new Error(`the conversation stayed busy for ${Math.round((opts.waitMs ?? 0) / 1000)} s`);
    const run = this.newRun({ own: true, detached: true, startIndex: entry.session.messages.length, ...(opts.taskId ? { taskId: opts.taskId } : {}) });
    entry.run = run;
    const limit = opts.limitMs
      ? setTimeout(() => {
          run.timedOut = true;
          void entry.session.abort();
        }, opts.limitMs)
      : undefined;
    try {
      opts.onStart?.();
      entry.started ??= Date.now();
      let error = await this.promptIn(entry, await makePrompt());
      let answer = answerSince(entry.session.messages, run.startIndex);
      for (let i = 0; !error && !answer.trim() && i < this.tuning.num("answer.empty_retries"); i++) {
        this.log.info(`${entry.key}: empty answer (${what}), asking again`);
        error = await this.promptIn(entry, this.decorate(entry, EMPTY_RETRY_NOTE));
        answer = answerSince(entry.session.messages, run.startIndex);
      }
      if (run.timedOut) error = `it was still not done after ${this.tuning.num("answer.task_timeout_min")} minutes, so I stopped it`;
      entry.lastUsed = Date.now();
      return { answer, tools: toolsSince(entry.session.messages, run.startIndex), error, run };
    } finally {
      if (limit) clearTimeout(limit);
      entry.run = undefined;
      release();
    }
  }

  /**
   * A turn the assistant takes by itself (a hamster finished, a prompt run from outside): in that session, when its
   * turn comes (jobs.report_wait_s at most), with the language of the last request. What it said, fit to be spoken.
   */
  private async ownTurn(
    key: string,
    prompt: string,
    opts: { language?: string } = {},
  ): Promise<{ entry: Entry; speech: string; display: string; tools: string[] }> {
    let last: Pick<TurnRequest, "language"> = {};
    try {
      last = JSON.parse(fs.readFileSync(warmupFile(), "utf8"));
    } catch {
      // no turn yet since the first start
    }
    const entry = await this.entry(key, { language: opts.language ?? last.language });
    const r = await this.runOwn(entry, "own", () => this.decorate(entry, this.withWaiting(entry, this.withCutOff(entry, prompt))), {
      waitMs: this.tuning.num("jobs.report_wait_s") * 1000,
    });
    if (r.error) throw new Error(r.error);
    const display = r.answer.trim();
    return { entry, speech: toSpeech(display), display, tools: r.tools };
  }

  /** The hamsters (the pi-hamsters package, when loaded): a finished job wakes the assistant where it was sent */
  private hookHamsters(): void {
    if (this.hamstersHooked) return;
    const api = (globalThis as Record<symbol, any>)[Symbol.for("pi-hamsters")];
    if (typeof api?.onFinished !== "function") return;
    this.hamstersHooked = true;
    this.tuneHamsters();
    if (typeof api.onEvent === "function") {
      api.onEvent((ev: HamsterTraceEvent) => {
        const origin = typeof ev.origin_session_id === "string" ? ev.origin_session_id : undefined;
        const key = origin ? this.sessionKeys.get(origin) : undefined;
        this.log.info(hamsterLogLine(ev, ev.phase === "started" ? key : undefined));
        const live = key ? this.settled.get(key) : undefined;
        this.events.publish(
          {
            t: "hamster",
            ...ev,
            ...(key ? { session_key: key } : {}),
            ...(key ? { conversation_id: this.conversationIdOf(key, live) } : {}),
            ...(key && (live?.thread ?? threadOf(key)) ? { thread: live?.thread ?? threadOf(key) } : {}),
          },
          isDetail(ev),
        );
      });
    }
    // I8: true once the report was spoken or delivered to its conversation; false: the runner tries again later
    api.onFinished((job: HamsterJob) =>
      this.onHamster(job).catch((err) => {
        this.log.error(`hamster ${job.id}: the assistant wasn't woken: ${(err as Error).message}`);
        return false;
      }),
    );
    this.log.info("hamsters: finished jobs wake the assistant");
  }

  /** Entries once made, by key, for synchronous lookups (kept in step with `entries`) */
  private settled = new Map<string, Entry>();

  /** Report a finished hamster job in the conversation that sent it. True when it reached that conversation (I8). */
  async onHamster(job: HamsterJob): Promise<boolean> {
    // the conversation that sent it: open now, or saved (it continues from disk); else a session of its own
    let key: string | undefined;
    for (const [k, p] of this.entries) {
      const e = await p.catch(() => undefined);
      if (e && job.origin?.sessionId && e.session.sessionId === job.origin.sessionId) {
        key = k;
        break;
      }
    }
    if (!key && job.origin?.sessionId) {
      const k = this.sessionKeys.get(job.origin.sessionId);
      if (k && !k.startsWith("early:") && (this.entries.has(k) || this.conversationFiles.get(k))) key = k;
    }
    if (!key && job.origin?.sessionFile) key = this.conversationFiles.keyFor(job.origin.sessionFile);
    key ??= `hamster:${job.id}`;
    const api = (globalThis as Record<symbol, any>)[Symbol.for("pi-hamsters")];
    const report: string =
      typeof api?.describe === "function"
        ? api.describe(job)
        : `[Hamster ${job.type}, job ${job.id}: ${job.status}]\nTask: ${job.task}\n${job.result ?? job.error ?? ""}`;
    const prompt =
      `${report}\n\n` +
      (job.status === "done"
        ? "Do what the report above asks; otherwise tell whoever sent it what came of it, briefly. "
        : "It didn't finish: say so briefly, and offer to try again if it still matters. ") +
      "If nobody needs to hear it, answer exactly [quiet].";
    const t0 = Date.now();
    this.reporting.add(job.id);
    let delivered = false;
    try {
      const { entry, speech, display } = await this.ownTurn(key, prompt);
      this.log.info(`hamster ${job.type}#${job.id} (${job.status}) reported to ${key} in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${speech || "(nothing)"}`);
      if (!saysNothing(speech)) {
        await this.publishNotice(
          {
            kind: "hamster",
            text: speech,
            ...(display !== speech ? { display } : {}),
            ref: job.id,
            note: job.type,
            session_key: key,
            session_id: entry.session.sessionId,
            conversation_id: this.conversationIdOf(key, entry),
            open_conversation_id: this.openId(entry),
            satellite_id: entry.satellite_id,
            device_id: entry.device_id,
            person: entry.person,
            quiet_s: quietSeconds(entry.lastRequest),
          },
          entry,
        );
      }
      delivered = true;
      return true;
    } finally {
      this.reporting.delete(job.id);
      this.traceJob(job, delivered, key);
    }
  }

  /** agent.job: a background job and whether its report reached its conversation */
  private traceJob(job: HamsterJob, reported: boolean, key: string): void {
    const api = (globalThis as Record<symbol, any>)[Symbol.for("pi-hamsters")];
    let record: Record<string, unknown> | undefined;
    try {
      record = typeof api?.record === "function" ? api.record(job.id) : undefined;
    } catch {
      record = undefined;
    }
    const end = job.finished ?? Date.now();
    const live = this.settled.get(key);
    // the contract's `type` field of agent.job would replace the event's own type: the job's type is `job_type`
    const { type: _recordType, ...rest } = (record ?? {}) as Record<string, unknown>;
    this.trace.add("agent.job", {
      job: job.id,
      job_type: job.type,
      model: job.model,
      queued_ms: job.created !== undefined ? (job.started ?? end) - job.created : undefined,
      run_ms: job.started !== undefined ? end - job.started : undefined,
      status: job.status,
      ...rest,
      reported,
      session: key,
      thread: live?.thread ?? threadOf(key),
      conversation_id: this.conversationIdOf(key, live),
    });
  }

  // ------------------------------------------------------------------------------------------ prompts from outside

  /** Whether the model is working for someone right now: a session answering */
  private async modelBusy(): Promise<boolean> {
    for (const p of this.entries.values()) {
      const e = await p.catch(() => undefined);
      if (e && (e.lane.busy || e.session.isStreaming)) return true;
    }
    return false;
  }

  /** Whether a conversation is going on: a session answering, or a request within conversation.active_s */
  async busy(now = Date.now()): Promise<boolean> {
    const activeMs = this.tuning.num("conversation.active_s") * 1000;
    for (const p of this.entries.values()) {
      const e = await p.catch(() => undefined);
      if (!e || e.key === WARMUP_KEY) continue;
      if (e.lane.busy || e.session.isStreaming || (e.lastRequest !== undefined && now - e.lastRequest < activeMs)) return true;
    }
    return false;
  }

  /**
   * A prompt run from outside (runprompt.ts): in a new conversation of its own, in the background. What the
   * assistant answers becomes a notice of kind `prompt` (nothing when it answers [quiet], or when all it did was
   * send a hamster: the job's report comes later, once).
   */
  async runPrompt(req: RunPromptRequest): Promise<{ started: boolean; reason?: string; conversation_id?: string }> {
    const text = promptText(this.cfg.cwd, req);
    if (req.only_if_idle && (await this.busy())) return { started: false, reason: "busy" };
    const person = req.person?.trim() || undefined;
    const title = req.title?.trim() || undefined;
    const id = newConversationId("run");
    const key = `conversation:${id}`;
    const wrapped = wrapPrompt(text, { person, title });
    const t0 = Date.now();
    this.log.info(`prompt ${title ?? id} started in ${key} (${person ?? "self"}${req.file ? `, file ${req.file}` : ""}): "${text.slice(0, 100)}"`);
    void (async () => {
      const { entry, speech, display, tools } = await this.ownTurn(key, wrapped, { language: req.language });
      if (person) entry.person = person;
      this.log.info(`prompt ${title ?? id} done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${speech || "(nothing)"}`);
      if (saysNothing(speech)) return;
      if (dispatchedJob(tools)) {
        this.log.info(`prompt ${title ?? id}: it sent a hamster, so its result comes with the job's report ([quiet] now)`);
        return;
      }
      await this.publishNotice(
        {
          kind: "prompt",
          text: speech,
          ...(display !== speech ? { display } : {}),
          title,
          prompt: req.file ? undefined : text.slice(0, 2000),
          started_by: person ? "person" : "self",
          person,
          session_key: key,
          session_id: entry.session.sessionId,
          conversation_id: id,
          open_conversation_id: this.openId(entry),
        },
        entry,
      );
    })().catch((err) => this.log.error(`prompt ${title ?? id} failed: ${(err as Error).message}`));
    return { started: true, conversation_id: id };
  }

  // ------------------------------------------------------------------------------------------ notices

  /** Home Assistant's conversation id for a session: from a conversation key, else its latest request's */
  private conversationIdOf(key: string, entry?: Entry): string | undefined {
    if (key.startsWith("conversation:")) return key.slice("conversation:".length);
    return entry?.conversationId;
  }

  /**
   * The conversation id that opens this session again from Home Assistant (notices.ts openableId): its own when
   * Home Assistant keeps it, else a new one mapped to the same session file. Undefined while nothing is saved.
   */
  private openId(entry: Entry): string | undefined {
    if (entry.openId) return entry.openId;
    const file = entry.session.sessionFile;
    if (!file || entry.key === WARMUP_KEY || !fs.existsSync(file)) return undefined;
    const cid = this.conversationIdOf(entry.key, entry);
    const id = cid ? openableId(cid) : newConversationId(entry.key.split(":")[0] || "s");
    if (`conversation:${id}` !== entry.key) this.conversationFiles.set(`conversation:${id}`, file);
    entry.openId = id;
    return id;
  }

  /**
   * What goes on everything the assistant says by itself (I4): the thread it belongs to, and whether it asks for a
   * reply (the decision model: conversation.notice_expects_answer_p; without one, whether it ends with a question)
   */
  private async noticeFields(entry: Entry | undefined, text: string): Promise<{ thread?: string; expects_answer: boolean }> {
    const p = await this.decideP("expects_answer", text, entry ? this.lastAnswerBefore(entry, text) : "");
    const expects = p !== undefined ? p >= this.tuning.num("conversation.notice_expects_answer_p") : expectsAnswerFallback(text);
    const thread = entry?.thread ?? (entry ? threadOf(entry.key) : undefined);
    return { ...(thread ? { thread } : {}), expects_answer: expects };
  }

  /** What the assistant said before this text (the conversation it speaks up in) */
  private lastAnswerBefore(entry: Entry, text: string): string {
    const answers = entry.session.messages.filter((m: any) => m.role === "assistant").map((m) => assistantText(m as never).trim()).filter(Boolean);
    const before = answers.at(-1) && toSpeech(answers.at(-1)!) === text ? answers.at(-2) : answers.at(-1);
    return before ?? "";
  }

  /** Something the assistant says by itself, for Home Assistant to deliver (notices.ts) */
  async publishNotice(n: Omit<Notice, "t">, entry?: Entry): Promise<void> {
    const extra = await this.noticeFields(entry, n.text);
    this.events.publish({ t: "notice", ...n, ...extra });
    this.log.info(`notice (${n.kind}${n.to ? ` to ${n.to}` : n.person ? `, ${n.person}` : ""}${extra.expects_answer ? ", expects an answer" : ""}): ${n.text}`);
  }
  private registerMessageTools(pi: any, holder: { entry?: Entry }): void {
    const text = (t: string) => ({ content: [{ type: "text", text: t }], details: {} });
    pi.registerTool({
      name: "send_message",
      label: "Pass a message on",
      description:
        "Pass a message on to someone in the household who isn't here (by name): they get a notification that " +
        "opens a new conversation with you holding the message, and can answer you there. Use it when asked to " +
        "tell, ask or remind someone. Write the message as you would say it to them, saying who it is from.",
      promptSnippet: "Pass a message on to someone who isn't here (they get a notification)",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Who it is for: their name" },
          message: { type: "string", description: "What they get, in your words to them" },
        },
        required: ["to", "message"],
      },
      execute: async (_id: string, params: { to: string; message: string }) => {
        const to = String(params.to ?? "").trim();
        const message = String(params.message ?? "").trim();
        if (!to || !message) return text("Say who it is for and what to tell them.");
        const cid = newConversationId("msg");
        const from = holder.entry?.person;
        this.messages.add(cid, { to, from, text: message, created: Date.now() });
        void this.publishNotice({
          kind: "message",
          text: message,
          to,
          from,
          person: to,
          conversation_id: cid,
          open_conversation_id: cid,
          session_key: `conversation:${cid}`,
        });
        return text(`Sent to ${to} as a notification. If ${to} answers, that is in a conversation of its own with you.`);
      },
    });
  }

  private registerListenTools(pi: any, holder: { entry?: Entry }): void {
    pi.registerTool({
      name: "not_for_me",
      label: "Not for me",
      description:
        "What you just heard was not said to you: the TV, the radio, or people talking to each other. Call it " +
        "instead of answering, with one short offhand (perhaps sarcastic) remark about what you heard, or with no " +
        "remark to stay quiet; vary it. Say nothing else. Afterwards you listen a few seconds for someone you know, " +
        "and go back to sleep if nobody speaks to you.",
      promptSnippet: "What you heard was not said to you (TV, radio, others talking): a remark or silence, then listen",
      parameters: {
        type: "object",
        properties: { remark: { type: "string", description: "What to say about it (plain words, read aloud), or empty to stay quiet" } },
      },
      execute: async (_id: string, p: { remark?: string }) => {
        const run = holder.entry?.run;
        if (run) run.notForMe = cleanRemark(p.remark ?? "") ?? "";
        return {
          content: [{ type: "text", text: "Done. End your turn now without saying anything more." }],
          details: {},
          terminate: true,
        };
      },
    });
  }

  // ------------------------------------------------------------------------------------------ voices

  private registerVoiceTools(pi: any, holder: { entry?: Entry }): void {
    const voices = this.voices!;
    const text = (t: string) => ({ content: [{ type: "text", text: t }], details: {} });
    pi.registerTool({
      name: "voice_learn",
      label: "Remember a voice",
      description:
        `${LABELS_EXPLAINED} When someone tells you who they are (or who is speaking), remember their voice: ` +
        'the voice id from the label (e.g. "3f2a" from [unknown voice 3f2a]) and their name. Next time their ' +
        "words come labelled with the name. Any voice heard in this conversation can be named, also several at " +
        'once ("3f2a, 8536") when they were all the same person (a known voice missed now and then); never a voice ' +
        "from another conversation or the TV. A known name again (\"it's me, Anders\" from an unknown voice) adds " +
        "that recording to them, if it sounds like them. Also to rename a known voice (voice = the old name). " +
        "The result says exactly what was remembered: tell them only that.",
      promptSnippet: "Remember who a voice belongs to ([unknown voice 3f2a] -> a name)",
      parameters: {
        type: "object",
        properties: {
          voice: { type: "string", description: 'The voice id(s) from the label, e.g. "3f2a" or "3f2a, 8536"; or a known name to rename' },
          name: { type: "string", description: "Who it is, as you want to call them" },
        },
        required: ["voice", "name"],
      },
      execute: async (_id: string, params: { voice: string | string[]; name: string }) => {
        const name = String(params.name ?? "").trim();
        if (!name) return text("Not remembered: say who it is (a name).");
        const ids = requestedIds(params.voice);
        if (!ids.length) return text("Not remembered: give the voice id from the label.");
        const heard = holder.entry?.voiceIds ?? new Set<string>();
        const outcomes: LearnOutcome[] = [];
        for (const id of ids) {
          // an id must have been heard in this conversation: never one from the TV or another room's talk
          if (/^[0-9a-f]{4}$/.test(id) && !heard.has(id)) {
            outcomes.push({ voice: id, ok: false, why: "not heard in this conversation" });
            continue;
          }
          try {
            const r = await voices.learn(id, name);
            outcomes.push({ voice: id, ok: true, name: r.name });
            if (holder.entry) holder.entry.awaitingName = undefined;
            this.log.info(`voice ${id} is now ${r.name}`);
          } catch (err) {
            const msg = (err as Error).message;
            outcomes.push({ voice: id, ok: false, why: /does not sound like/.test(msg) ? `${msg}; a longer sentence may help` : msg });
          }
        }
        const report = learnReport(name, outcomes);
        this.log.info(`voice_learn ${ids.join(", ")} -> ${name}: ${report}`);
        return text(report);
      },
    });
    pi.registerTool({
      name: "voice_forget",
      label: "Forget a voice",
      description: "Forget a known voice by name, e.g. when it was learned wrong or someone asks you to.",
      promptSnippet: "Forget a known voice",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      execute: async (_id: string, params: { name: string }) => {
        try {
          await voices.forget(params.name);
          return text(`Forgot the voice of ${params.name}.`);
        } catch (err) {
          return text(`Could not forget it: ${(err as Error).message}`);
        }
      },
    });
    pi.registerTool({
      name: "voice_list",
      label: "Known voices",
      description: "The voices you know by name, and the unknown voices heard lately (their ids).",
      promptSnippet: "List the voices you know",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        try {
          const r = await voices.list();
          const known = r.known.map((v) => v.name).join(", ") || "none";
          const recent = r.recent.map((v) => v.id).join(", ") || "none";
          return text(`Known voices: ${known}. Unknown voices heard lately: ${recent}.`);
        } catch (err) {
          return text(`Could not read the voices: ${(err as Error).message}`);
        }
      },
    });
  }

  // ------------------------------------------------------------------------------------------ past conversations

  /** The session files of the sessions open now (not to be deleted) */
  private async filesInUse(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const p of this.entries.values()) {
      const e = await p.catch(() => undefined);
      const f = e?.session.sessionManager.getSessionFile();
      if (f) out.add(path.resolve(f));
    }
    return out;
  }

  private async expireConversations(): Promise<void> {
    try {
      const gone = history.expire(sessionsDir(), this.tuning.num("memory.conversations_keep_d"), await this.filesInUse());
      if (gone.length) {
        this.log.info(`deleted ${gone.length} saved conversation(s) older than ${this.tuning.num("memory.conversations_keep_d")} days`);
      }
    } catch (err) {
      this.log.error(`expiring saved conversations failed: ${(err as Error).message}`);
    }
  }
  private registerHistoryTools(pi: any, holder: { entry?: Entry }): void {
    const tz = () => this.tz;
    const text = (t: string) => ({ content: [{ type: "text", text: t }], details: {} });
    const keep = this.tuning.num("memory.conversations_keep_d");
    const kept = keep > 0 ? `the last ${keep} days` : "all of them";
    const parseDay = (s?: string, end = false) => {
      if (!s?.trim()) return undefined;
      const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s.trim()) ? `${s.trim()}T${end ? "23:59:59" : "00:00:00"}` : s);
      return Number.isNaN(t) ? undefined : t;
    };
    pi.registerTool({
      name: "conversation_search",
      label: "Search past conversations",
      description:
        `Search the conversations you have had (${kept} are kept): by words that were said, and/or by date. Use it ` +
        "when someone refers to something you talked about before, or asks what you talked about. Returns ids, " +
        "dates and the lines that match; read one in full with conversation_read.",
      promptSnippet: "Search past conversations by words or date",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to look for (any of them). Empty: the latest conversations" },
          from: { type: "string", description: 'Only from this day on, "YYYY-MM-DD"' },
          to: { type: "string", description: 'Only up to this day, "YYYY-MM-DD"' },
          limit: { type: "number", description: "At most this many (default 10)" },
        },
      },
      execute: async (_id: string, p: { query?: string; from?: string; to?: string; limit?: number }) => {
        const current = holder.entry?.session.sessionManager.getSessionFile();
        const hits = history
          .search(sessionsDir(), { query: p.query, from: parseDay(p.from), to: parseDay(p.to, true), limit: p.limit })
          .filter((h) => !current || path.resolve(h.conversation.file) !== path.resolve(current));
        return text(history.describeHits(hits, tz()));
      },
    });
    pi.registerTool({
      name: "conversation_read",
      label: "Read a past conversation",
      description: "Read a past conversation in full, by its id from conversation_search.",
      promptSnippet: "Read a past conversation",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (_id: string, p: { id: string }) => {
        const c = history.find(sessionsDir(), p.id);
        return text(c ? history.describeConversation(c, tz()) : `No saved conversation ${p.id}.`);
      },
    });
    pi.registerTool({
      name: "conversation_delete",
      label: "Delete a past conversation",
      description:
        "Delete a saved conversation for good, by its id from conversation_search. Only when someone asks you to " +
        "delete or forget a conversation: find it first, and make sure it is the one they mean. It cannot be undone. " +
        "If your short-term memory note mentions it, take that out of the note too.",
      promptSnippet: "Delete a past conversation for good (only when asked)",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: async (_id: string, p: { id: string }) => {
        const c = history.find(sessionsDir(), p.id);
        if (!c) return text(`No saved conversation ${p.id}.`);
        const current = holder.entry?.session.sessionManager.getSessionFile();
        if (current && path.resolve(current) === path.resolve(c.file)) {
          return text("That is the conversation you are in now: it can be deleted once it is over.");
        }
        if (!history.remove(sessionsDir(), c.id, await this.filesInUse())) {
          return text("That conversation is still open on another device: it can be deleted once it is over.");
        }
        this.log.info(`conversation ${c.id} deleted on request`);
        return text(`Deleted conversation ${c.id} for good.`);
      },
    });
  }

  /**
   * The words are an unknown voice's that may not have been said to pi (voiceText adds the note): not when they
   * opened the conversation (the wake word or the talk button says they talk to pi), nor when the voice is the
   * conversation's speaker (the turn service says so, or it spoke as the speaker before: #3)
   */
  private unknownSpeaker(entry: Entry, text: string, opening = false, hint = false): boolean {
    if (!this.voices) return false;
    return strangerInConversation({ id: filterVoices(text).speaker?.id, opening, speakers: entry.speakers, hint });
  }

  /** The first request of a conversation: after a wake word (the noise filter's first check), or a new session */
  private static opening(entry: Entry, screen?: string): boolean {
    return screen === "first" || (!entry.requests && screen !== "retry");
  }

  /**
   * The speaker-labelled transcript as pi gets it: later stretches by unknown voices (TV, radio) left out, and
   * a note about an unknown speaker: ask who is speaking (once, and again after voice.ask_again_d), or that it may
   * be the TV. No note for the conversation's own speaker.
   */
  private async voiceText(
    entry: Entry,
    text: string,
    playing?: string,
    opening = false,
    hint = false,
  ): Promise<{ text: string; note: boolean }> {
    const f = filterVoices(text);
    if (f.dropped.length) {
      this.log.info(`${entry.key}: left out ${f.dropped.length} stretch(es) by other unknown voices: ${f.dropped.map((d) => `"${d.text.slice(0, 60)}"`).join(", ")}`);
    }
    const id = f.speaker?.id;
    // asked who they are and not named yet: what they say now is probably the answer
    const waiting = entry.awaitingName;
    if (waiting && this.voices && f.speaker && !f.speaker.name && (!id || !waiting.id || id === waiting.id || hint)) {
      if (++waiting.tries >= NAME_TRIES) entry.awaitingName = undefined;
      return { text: `${awaitingNameNote(id ?? waiting.id)} ${f.text}`, note: true };
    }
    if (id && this.voices) {
      // later in the conversation, its own speaker (it opened it, or the turn service says so): no note, nothing to
      // ask again. The opening itself is when to ask (the opener is already in speakers by now)
      if (!opening && (entry.speakers.has(id) || hint)) return { text: f.text, note: false };
      const decision = await this.asker!.decide(id, Date.now(), opening);
      if (decision.ask) entry.awaitingName = { id, tries: 0 };
      return { text: `${unknownSpeakerNote(id, decision, Date.now(), playing, opening)} ${f.text}`, note: true };
    }
    // never a guess: a voice that has neither a name nor an id yet is asked for when it opens the conversation
    if (!id && opening && this.voices && f.speaker?.unknown) {
      entry.awaitingName = { id: "", tries: 0 };
      return { text: `${UNIDENTIFIED_OPENING_NOTE} ${f.text}`, note: true };
    }
    return { text: f.text, note: false };
  }

  private async tickWakeups(): Promise<void> {
    if (!this.cfg.wakeups) return;
    const maxLate = this.tuning.num("jobs.wakeup_max_late_min") * 60_000;
    for (const w of this.wakeups.takeDue()) {
      if (Date.now() - w.at > maxLate) {
        this.log.info(`wake-up missed (the bridge was not running): ${describeWakeup(w, this.tz)}`);
        continue;
      }
      void this.fireWakeup(w);
    }
  }

  /**
   * A short turn of its own for a due wake-up, in the session it was set in (any key; resumed from disk if let go)
   * when its turn comes there, else in a session of its own. The reply goes out on the event stream.
   */
  async fireWakeup(w: Wakeup): Promise<void> {
    let key = `wakeup:${w.id}`;
    const s = sessionOf(w);
    if (s && (this.entries.has(s) || (ConversationFiles.resumable(s) && this.conversationFiles.get(s)))) key = s;
    const tz = this.tz;
    let last: Pick<TurnRequest, "language" | "instructions"> = {};
    try {
      last = JSON.parse(fs.readFileSync(warmupFile(), "utf8"));
    } catch {
      // no turn yet since the first start
    }
    let entry: Entry | undefined;
    try {
      entry = await this.entry(key, {
        language: w.language ?? last.language,
        satellite_id: w.satellite_id,
        device_id: w.device_id,
      });
      const e = entry;
      const created = new Date(w.created);
      const r = await this.runOwn(
        e,
        "wakeup",
        () =>
          this.decorate(
            e,
            this.withCutOff(
              e,
              `[Wake-up] On ${dayLabel(created, tz)} at ${hhmm(created, tz)} you set this wake-up for now: "${w.note}". ` +
                "You now speak up by yourself on the voice device, without being asked. Say it in one or two short " +
                "sentences, as you would to the people in the room. End with a question if you want an answer.",
            ),
          ),
        { waitMs: this.tuning.num("jobs.report_wait_s") * 1000 },
      );
      e.device = e.satellite_id ?? w.satellite_id ?? e.device_id ?? w.device_id;
      if (r.error) throw new Error(r.error);
      const speech = toSpeech(r.answer);
      if (!speech) throw new Error("no reply");
      this.log.info(`wake-up ${w.id}: ${speech}`);
      e.person ??= w.person;
      this.events.publish({
        t: "wakeup",
        wakeup_id: w.id,
        // the device the conversation was on last (#18)
        satellite_id: e.satellite_id ?? w.satellite_id,
        device_id: e.device_id ?? w.device_id,
        session_id: e.session.sessionId,
        session_key: key,
        conversation_id: this.conversationIdOf(key, e),
        open_conversation_id: this.openId(e),
        person: e.person,
        note: w.note,
        text: speech,
        ...(await this.noticeFields(e, speech)),
      });
    } catch (err) {
      this.log.error(`wake-up ${w.id} failed: ${(err as Error).message}`);
      // still say something: what it was about (not the note-to-self as if it were the reply)
      const text = `A reminder I set for now: ${w.note}`;
      this.events.publish({
        t: "wakeup",
        wakeup_id: w.id,
        satellite_id: entry?.satellite_id ?? w.satellite_id,
        device_id: entry?.device_id ?? w.device_id,
        person: w.person,
        note: w.note,
        text,
        failed: true,
        ...(entry?.thread ? { thread: entry.thread } : {}),
        expects_answer: false,
      });
    }
  }

  /** What pi said about an unknown voice's words, held until it decided they were said to it, goes out now */
  private releaseHold(run: Run): void {
    const held = run.hold;
    if (!held) return;
    run.hold = undefined;
    if (run.notForMe !== undefined) return;
    const to = run.writer ?? (run.buffer ? { write: (s: string) => run.buffer!.push(s) } : undefined);
    if (to) for (const line of held) to.write(line);
  }

  /** Spoken text goes out: counted for the timing, the trace and a cut-off note */
  private emitText(run: Run, w: { write(s: string): unknown }, s: string): void {
    if (!s) return;
    w.write(`${JSON.stringify({ t: "text", d: s })}\n`);
    run.sent += s;
    if (s.trim()) {
      run.lastTextAt = Date.now();
      run.firstTextAt ??= Date.now();
      run.spokeSomething = true;
      run.timing.textSent(s.length);
    }
  }

  private onEvent(entry: Entry, event: { type: string; [k: string]: any }): void {
    const run = entry.run;
    if (!run) return;
    // an early answer that no request has adopted yet: its output waits in the buffer
    const w: { write(s: string): unknown } | undefined = run.detached
      ? undefined
      : run.hold
        ? { write: (s: string) => run.hold!.push(s) }
        : run.writer ?? (run.buffer ? { write: (s: string) => run.buffer!.push(s) } : undefined);
    switch (event.type) {
      case "message_start":
        if (event.message?.role === "assistant") run.timing.llmStart();
        break;
      case "message_update": {
        const ame = event.assistantMessageEvent;
        if (typeof ame?.delta === "string") run.timing.llmDelta(ame.type === "text_delta" ? ame.delta.length : 0);
        if (ame?.type === "text_delta" && w && run.notForMe === undefined) {
          this.emitText(run, w, run.filter.push(ame.delta));
        }
        break;
      }
      case "message_end": {
        if (event.message?.role === "assistant") run.timing.llmEnd();
        const txt = assistantText(event.message);
        if (txt) run.lastAssistant = txt;
        if (w && event.message?.role === "assistant" && run.notForMe === undefined) {
          const s = run.filter.flush();
          // separate consecutive assistant messages (e.g. "Let me check." ... tools ... "Done.")
          const sep = s.trim() || run.spokeSomething ? " " : "";
          if (s || sep) this.emitText(run, w, `${s}${sep}`);
        }
        if (run.hold && event.message?.role === "assistant") {
          const calls = toolCalls(event.message);
          if (calls.some((c) => LISTEN_TOOLS.includes(c))) {
            run.hold = undefined; // not said to pi: what it wrote first was its thinking aloud
          } else if (!calls.length && wroteListenTool(txt)) {
            // it meant to call not_for_me but wrote it out: the same, staying quiet
            run.hold = undefined;
            run.notForMe = "";
            this.log.info(`${entry.key}: not_for_me written as text, taken as the call`);
          } else if (calls.length && calls.every((c) => DECIDING_TOOLS.includes(c))) {
            run.hold = []; // still deciding (looking up the voices): what it wrote around that is thinking aloud
          } else {
            this.releaseHold(run); // it answers (or works on it): say it
          }
        }
        break;
      }
      case "tool_execution_end":
        run.toolsRunning = Math.max(0, (run.toolsRunning ?? 0) - 1);
        run.timing.toolEnd(String(event.toolCallId));
        break;
      case "tool_execution_start":
        run.toolsRunning = (run.toolsRunning ?? 0) + 1;
        if (run.detached) {
          const task = this.tasks.get(run.taskId);
          if (task) task.tool = toolSummary(event.toolName, event.args);
        }
        run.timing.toolStart(String(event.toolCallId), String(event.toolName));
        w?.write(`${JSON.stringify({ t: "activity", d: toolSummary(event.toolName, event.args) })}\n`);
        break;
    }
  }

  /**
   * Start the answer early (speculation.ts): a turn detection service thinks the request is complete. The
   * conversation used last (a follow-up, within two minutes) or a new one; the output and tool calls wait. It takes
   * the session's lane only when that is free.
   */
  async prepare(text: string, turn?: number): Promise<boolean> {
    if (!this.tuning.flag("answer.early")) return false;
    if (this.early && sameRequest(this.early.text, text)) return true;
    if (this.early) await this.discardEarly("the speaker went on");
    // turn 1: a new conversation (each wake word starts one); later turns: the conversation used last
    const recent = await this.recentEntry(120_000);
    let entry = turn === 1 ? undefined : recent;
    // a new session right after a conversation would take that conversation's place in the model server's cache
    // (it starts with the same system prompt), and the next turn there would read its whole prompt again
    if (!entry && recent) return false;
    let key = entry?.key;
    let isNew = false;
    if (!entry) {
      let last: TurnRequest = {} as TurnRequest;
      try {
        last = JSON.parse(fs.readFileSync(warmupFile(), "utf8"));
      } catch {
        // no request yet since the first start
      }
      key = `early:${randomUUID()}`;
      isNew = true;
      const p = this.create(key, last);
      this.entries.set(key, p);
      entry = await p;
      this.settled.set(key, entry);
    }
    const media = this.lastMedia && Date.now() - this.lastMedia.at < 120_000 ? this.lastMedia.media : undefined;
    const opening = isNew || !entry.requests;
    // busy, or an interruption note is waiting (it belongs in front of the real request)
    const release = this.early || this.interruptions.peek(key!, Infinity) ? undefined : entry.lane.tryAcquire("early");
    if (!release) {
      if (isNew) this.dispose(key!, entry);
      return false;
    }
    const voiced = (await this.voiceText(entry, text, describeMedia(media), opening)).text;
    const contextSent = entry.contextSent;
    const leafBefore = entry.session.sessionManager.getLeafId();
    const prompt = this.decorate(entry, this.withWaiting(entry, voiced));
    const run = this.newRun({
      startIndex: entry.session.messages.length,
      buffer: [],
      gate: new Gate(),
      hold: this.unknownSpeaker(entry, text, opening) ? [] : undefined,
    });
    entry.run = run;
    const session = entry.session;
    const done = session
      .prompt(prompt, { expandPromptTemplates: false })
      .then(() => session.waitForIdle())
      .then(
        () => undefined,
        (err) => (err as Error).message,
      );
    const early: Early = { key: key!, entry, text, run, leafBefore, contextSent, isNew, done, at: Date.now(), release };
    early.timer = setTimeout(() => {
      if (this.early === early) void this.discardEarly("no request came");
    }, this.tuning.num("answer.early_keep_s") * 1000);
    this.early = early;
    this.log.info(`${key}: early answer started: "${text.slice(0, 80)}"`);
    return true;
  }

  /** The conversation used last, if within maxAgeMs and not busy */
  private async recentEntry(maxAgeMs: number): Promise<Entry | undefined> {
    let best: Entry | undefined;
    for (const [key, p] of this.entries) {
      if (key === WARMUP_KEY || key.startsWith("early:")) continue;
      const e = await p.catch(() => undefined);
      if (e && !e.lane.busy && Date.now() - e.lastUsed < maxAgeMs && (!best || e.lastUsed > best.lastUsed)) best = e;
    }
    return best;
  }

  /**
   * Back to before the first user message after `leafBefore`: navigating to it puts the session at that message's
   * parent (pi may have put entries of its own, such as the model, between them)
   */
  private async rewind(entry: Entry, leafBefore: string | null): Promise<boolean> {
    const sm = entry.session.sessionManager;
    const all = sm.getEntries() as any[];
    const from = leafBefore ? all.findIndex((x) => x.id === leafBefore) + 1 : 0;
    const first = all.slice(from).find((x) => x.type === "message" && x.message?.role === "user");
    if (!first) return false;
    try {
      await entry.session.navigateTree(first.id, { summarize: false });
      return true;
    } catch (err) {
      this.log.error(`rewinding ${entry.key} failed: ${(err as Error).message}`);
      return false;
    }
  }

  /** Throw an early answer away: stop pi, and rewind the session (or drop the session made for it) */
  private async discardEarly(why: string): Promise<void> {
    const e = this.early;
    if (!e) return;
    this.early = undefined;
    clearTimeout(e.timer);
    e.run.gate!.open(false);
    await e.entry.session.abort().catch(() => undefined);
    await e.done;
    await sleep(this.tuning.num("answer.abort_settle_ms")); // the model server lets go of the slot
    e.entry.run = undefined;
    if (e.isNew) {
      const file = e.entry.session.sessionManager.getSessionFile();
      this.dispose(e.key, e.entry);
      if (file) fs.rmSync(file, { force: true });
    } else {
      await this.rewind(e.entry, e.leafBefore);
      e.entry.contextSent = e.contextSent;
    }
    e.release();
    this.log.info(`${e.key}: early answer thrown away (${why}): "${e.text.slice(0, 60)}"`);
  }

  /**
   * The early answer for this request, if there is one: same words, and either the same conversation (a follow-up)
   * or a new conversation that has no session yet. Any other early answer is thrown away first. A new session
   * adopted takes the request's key everywhere (#30): its entry, its file and its hamsters' way back.
   */
  private async adoptEarly(key: string, text: string): Promise<Early | undefined> {
    const e = this.early;
    if (!e) return undefined;
    const fits = e.isNew ? !this.entries.has(key) : e.key === key;
    // the early text's voice label went to pi: it must be the same voice as in the final text
    const sameVoice = sameFirstVoice(e.text, text);
    if (!fits || !sameRequest(e.text, text) || !sameVoice || Date.now() - e.at > this.tuning.num("answer.early_keep_s") * 1000) {
      await this.discardEarly(!fits ? "another conversation" : sameVoice ? "different words" : "another voice label");
      return undefined;
    }
    this.early = undefined;
    clearTimeout(e.timer);
    if (e.isNew) {
      this.entries.delete(e.key);
      this.settled.delete(e.key);
      e.entry.key = key;
      e.entry.thread = threadOf(key);
      e.key = key;
      this.entries.set(key, Promise.resolve(e.entry));
      this.settled.set(key, e.entry);
      this.sessionKeys.set(e.entry.session.sessionId, key);
      const file = e.entry.session.sessionFile;
      if (file) this.conversationFiles.set(key, file);
    }
    this.log.info(`${key}: early answer adopted (${Date.now() - e.at} ms ahead)`);
    return e;
  }

  /** The agent.turn trace event of a request */
  private traceTurn(tr: TurnTrace, timing: TurnTiming, outcome: string): void {
    const j = timing.toJSON();
    this.trace.add("agent.turn", {
      ...tr,
      outcome,
      timing: { first_token: j.llm[0]?.first_token, first_text: j.first_text, done: j.done, detached: j.detached },
      tools: j.tools.map((t) => ({ name: t.name, ms: t.ms })),
    });
  }

  async turn(req: TurnRequest, res: http.ServerResponse): Promise<void> {
    const text = (req.text ?? "").trim();
    const key = sessionKeyOf(req);
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
    const send = (ev: BridgeEvent) => res.write(`${JSON.stringify(ev)}\n`);
    const timing = new TurnTiming();
    const arrived = Date.now();
    const cps = this.tuning.num("answer.speech_cps");
    const tr: TurnTrace = {
      session: key,
      from: req.from,
      thread: req.thread?.trim() || threadOf(key),
      conversation_id: req.conversation_id,
      satellite: req.satellite ?? req.satellite_id ?? undefined,
      box_session: req.box_session,
      turn: req.turn,
      heard: text,
      notes: [],
      decision_queries: [],
      ...(req.continuation ? { continuation: true } : {}),
    };
    if (validTimeZone(req.time_zone)) this.haTimeZone = req.time_zone;
    this.rememberForWarmup(req);
    this.lastMedia = { at: Date.now(), media: req.media };
    // an answer already started on these words (POST /v1/prepare)? Before the session lookup: it may bring one
    const early = this.early ? await this.adoptEarly(key, text) : undefined;
    let entry: Entry;
    try {
      entry = early ? early.entry : await this.entry(key, req);
    } catch (err) {
      send({ t: "error", message: `Could not start a pi session: ${(err as Error).message}` });
      res.end();
      this.traceTurn(tr, timing, "error");
      return;
    }
    tr.session_id = entry.session.sessionId;
    tr.new_session = !entry.requests && !entry.summarizedBefore && (early ? early.isNew : entry.session.messages.length === 0);
    entry.lastUsed = Date.now();
    entry.lastRequest = Date.now();
    entry.thread = req.thread?.trim() || threadOf(key) || entry.thread;
    if (req.conversation_id) entry.conversationId = req.conversation_id;
    // notices and wake-ups go to the device of the latest request, whatever the key (#18)
    if (req.satellite_id || req.device_id) {
      entry.satellite_id = req.satellite_id ?? null;
      entry.device_id = req.device_id ?? null;
    }
    const filtered = filterVoices(text);
    entry.speaking = filtered.speaker;
    for (const id of voiceIds(text)) entry.voiceIds.add(id);
    entry.person = personOf(req.user?.name, entry.speaking?.name, entry.person);
    timing.session_ready = timing.now();
    this.log.info(
      `${key}: turn${entry.person ? ` (${entry.person})` : ""}${req.continuation ? " (continuation)" : ""}` +
        `${req.from ? ` from ${req.from}` : ""}${req.satellite ?? req.satellite_id ? ` on ${req.satellite ?? req.satellite_id}` : ""}: "${text.slice(0, 100)}"`,
    );

    let heard = filtered.text;

    // Woken by the TV? Then pi never sees this text: a remark about it (first), or a quiet end (retry)
    if (req.screen === "first" || req.screen === "retry") {
      const v = await this.screen(entry, req, heard);
      timing.screened = timing.now();
      tr.screen = { stage: req.screen, p: v.probability, verdict: v.verdict };
      this.log.info(`${key}: screened (${req.screen}) in ${timing.screened - (timing.session_ready ?? 0)} ms: ${v.verdict}`);
      if (v.verdict === "noise") {
        if (early) {
          this.early = early;
          await this.discardEarly("not meant for the assistant");
        }
        // first: a remark, or nothing (then the voice device only listens); retry: end quietly
        let screened = "dismiss";
        if (req.screen === "first" && v.quiet) screened = "listen";
        else if (req.screen === "first") {
          send({ t: "text", d: toSpeech(v.remark || "Was that meant for me?") });
          screened = "noise";
        }
        timing.done = timing.now();
        send({ t: "done", screened, timing });
        res.end();
        if (screened === "dismiss") this.conversationEnded(entry, "dismissed");
        this.traceTurn(tr, timing, "noise");
        return;
      }
    }
    const meta = { conversation_id: req.conversation_id, device_id: req.device_id, satellite_id: req.satellite_id };
    const opening = Bridge.opening(entry, req.screen);
    entry.requests = (entry.requests ?? 0) + 1;
    // the opener of a conversation is its speaker (no stranger note for them later: #3)
    if (opening && filtered.speaker?.id) entry.speakers.add(filtered.speaker.id);
    const isVoice = !!(req.satellite_id || req.device_id);
    const before = this.lastAnswerText(entry);

    // A voice device listens again after each answer: the decision model judges, alongside the answer, whether the
    // person wants the conversation to end (then the device stops listening after this reply)
    const ending = isVoice && heard.trim() ? this.decideP("end", heard, before, tr) : Promise.resolve(undefined);

    // Said while the assistant talked (its voice was ducked): what did "stop" (or whatever it was) mean? (I7)
    const maxNoteAge = this.tuning.num("interrupt.note_max_age_s") * 1000;
    const interrupted = !!this.interruptions.peek(key, maxNoteAge);
    // only on a clear signal (the device says so, or the turn service noted an interruption): a guess from the
    // answer's length would take ordinary replies for "stop"
    const talking = req.while_speaking === true || interrupted;
    let control: Control | undefined;
    let stopReading: StopReading | undefined;
    if (talking && heard.trim() && !req.continuation && !early) {
      const readings = await this.decideReadings("stop_meaning", heard, before, undefined, tr);
      const ahead = readings ? clearlyAhead(readings, this.tuning.num("interrupt.stop_meaning_p")) : undefined;
      if (ahead) {
        stopReading = ahead.reading as StopReading;
        control = STOP_CONTROL[stopReading];
        tr.stop_meaning = stopReading;
        this.log.info(`${key}: said while talking, meant ${stopReading} (${ahead.p.toFixed(2)})`);
        // the answer before was stopped there (not when it was nothing: it goes on)
        if (stopReading !== "nothing" && entry.lastAnswer && !interrupted) {
          entry.cutOff = {
            why: "stopped",
            sent: entry.lastAnswer.text,
            heardChars: heardChars(entry.lastAnswer.text, entry.lastAnswer.firstTextAt, arrived, cps),
            at: arrived,
          };
        }
        if (stopReading === "nothing" || stopReading === "end") {
          // nothing for the agent to answer: the device acts on the verdict
          if (stopReading === "nothing") this.interruptions.take(key, maxNoteAge);
          timing.done = timing.now();
          tr.control = control;
          send({ t: "done", session_id: entry.session.sessionId, timing, control, ...(control === "end" ? { end: true } : {}) });
          res.end();
          if (control === "end") this.conversationEnded(entry, "ended");
          this.traceTurn(tr, timing, control === "end" ? "ended" : "interrupted");
          return;
        }
      }
    }

    // The speaker went on right after the end of the turn (I6): the answer started for the first part stops, and
    // both parts are answered as one request
    let continued: LastTurn | undefined;
    if (req.continuation && !early) {
      const lt = entry.lastTurn;
      const windowMs = (this.tuning.num("turn.continue_window_s") + 10) * 1000;
      if (lt && !lt.run.detached && (lt.running || (lt.finishedAt !== undefined && arrived - lt.finishedAt < windowMs))) {
        continued = lt;
        if (lt.running && entry.run === lt.run) {
          lt.run.aborted = "continued";
          lt.run.cutAt = arrived;
          this.log.info(`${key}: the speaker went on: the answer started is stopped`);
          await entry.session.abort().catch(() => undefined);
        }
      }
    }

    // The answer before was cut off (someone interrupted it: Home Assistant dropped its request) and is still
    // being aborted: this request is what they said instead, so wait for that rather than queue behind it
    if (entry.run?.abandoned && entry.run !== early?.run) {
      const t0 = Date.now();
      void entry.session.abort().catch(() => undefined);
      const waitMs = this.tuning.num("answer.abandoned_wait_s") * 1000;
      while (entry.run?.abandoned && Date.now() - t0 < waitMs) await sleep(50);
      await sleep(this.tuning.num("answer.abort_settle_ms")); // the model server lets go of the slot
      this.log.info(`${key}: waited ${Date.now() - t0} ms for the interrupted answer to stop`);
    }

    const budgetMs = Math.max(0.2, req.budget_s ?? this.tuning.num("answer.budget_s")) * 1000;
    const stopNote =
      stopReading === "stop_media"
        ? "[System: they said this while you were talking, and your voice was turned down. It most likely means: stop what is playing (music, the TV, a timer), not your answer.]"
        : stopReading === "quiet_listen"
          ? "[System: they said this while you were talking, and you stopped. If they only wanted you to stop and listen, answer exactly [quiet]; otherwise answer what they said.]"
          : undefined;
    const quietAllowed = stopReading === "quiet_listen";
    const hint = req.same_speaker === true;

    // The prompt, made when the session is free for it (the notes are about that moment)
    const makePrompt = async (rewound: boolean): Promise<string> => {
      if (early) return "";
      let words = heard;
      if (continued) {
        // both parts as one request; if the first part's answer could not be taken back, say what it went on from
        const rest = sameFirstVoice(continued.heard, heard) ? heard.replace(/^\s*\[[^\]\n]{1,60}\]\s*/, "") : heard;
        words = rewound ? `${continued.heard} ${rest}` : rest;
      }
      const expected = req.voice_check?.expected?.trim();
      // with a voice check, the check is the only question about the voice (no "who are you" note as well)
      const v = await this.voiceText(entry, continued ? words : text, describeMedia(req.media), expected ? false : opening, hint || !!expected);
      if (v.note) tr.notes.push("unknown-voice");
      let prompt = v.text;
      if (expected) {
        prompt = `${voiceCheckNote(expected)} ${prompt}`;
        tr.notes.push("voice-check");
      }
      if (continued && !rewound) {
        prompt = `[System: they went on right after: this continues what they said just before ("${continued.heard.slice(-300)}"), as one request.] ${prompt}`;
        tr.notes.push("continuation");
      }
      if (continued && continued.run.sent.trim()) {
        const c: CutOff = {
          why: "continued",
          sent: continued.run.sent,
          heardChars: heardChars(continued.run.sent, continued.run.firstTextAt, continued.run.cutAt ?? arrived, cps),
          at: arrived,
        };
        if (c.heardChars !== 0) {
          prompt = `${cutOffNote(c)} ${prompt}`;
          tr.notes.push("cut-off");
        }
      }
      if (req.screen === "retry") prompt = withScreenContext(prompt, req.screen_previous);
      const n = this.interruptions.take(key, maxNoteAge);
      if (n) {
        // the interruption note says what was heard: no second note about the same answer
        prompt = `${interruptionNote(n)} ${prompt}`;
        entry.cutOff = undefined;
        tr.notes.push("interruption");
      } else prompt = this.withCutOff(entry, prompt, tr.notes);
      if (stopNote) {
        prompt = `${stopNote} ${prompt}`;
        tr.notes.push("stop");
      }
      // who is writing (or talking on their phone): the assistant can't tell that from the words
      const user = req.user?.name?.trim();
      if (user) prompt = `${userNote(user)} ${prompt}`;
      prompt = this.withWaiting(entry, prompt, tr.notes);
      // the first answer in the conversation of a message passed on: what was passed on, from whom
      const passed = key.startsWith("conversation:") ? this.messages.take(key.slice("conversation:".length)) : undefined;
      if (passed) {
        const at = new Date(passed.created);
        prompt = `${passedOnNote(passed, `${dayLabel(at, this.tz)} ${hhmm(at, this.tz)}`)} ${prompt}`;
        tr.notes.push("passed-on");
      }
      return this.decorate(entry, prompt, tr.notes);
    };
    entry.started ??= Date.now();
    entry.device = req.satellite_id ?? req.device_id ?? entry.device;

    // The session's lane: an early answer holds it already; a task going on in the background, or anything that
    // does not let go within the budget, means this request is answered as a turn of its own afterwards (#10–#12)
    let release: Release | undefined = early?.release;
    if (!release && entry.lane.holder !== "task") release = await entry.lane.acquire("turn", budgetMs);
    if (!release) {
      const taskId = randomUUID();
      this.tasks.set(taskId, { task_id: taskId, session_key: key, state: "queued", started: Date.now(), seconds: 0 });
      send({ t: "text", d: req.busy_message || "I'm still working on the last thing. I'll get to that right after." });
      timing.done = timing.now();
      send({ t: "done", queued: true, task_id: taskId, session_id: entry.session.sessionId, timing });
      res.end();
      this.log.info(`${key}: busy (${entry.lane.holder ?? "?"}): answered as its own turn ${taskId} afterwards`);
      tr.queued = true;
      tr.task_id = taskId;
      this.traceTurn(tr, timing, "detached");
      void this.followUp(entry, key, taskId, () => makePrompt(false), meta, req).catch((err) =>
        this.log.error(`${key}: follow-up ${taskId} failed: ${(err as Error).message}`),
      );
      return;
    }

    let rewound = false;
    if (continued && !continued.running && continued.leafAfter !== undefined && entry.session.sessionManager.getLeafId() === continued.leafAfter) {
      rewound = await this.rewind(entry, continued.leafBefore);
      if (rewound) this.log.info(`${key}: the first part and its answer were taken back; both parts go as one request`);
    }
    const prompt = await makePrompt(rewound);

    const run: Run = early
      ? early.run
      : this.newRun({
          writer: res,
          timing,
          meta,
          startIndex: entry.session.messages.length,
          hold: this.unknownSpeaker(entry, text, opening, hint) ? [] : undefined,
        });
    if (early) {
      // what the early answer said so far goes out now, the rest as it comes; its tool calls may run
      for (const line of run.buffer ?? []) res.write(line);
      run.buffer = undefined;
      run.writer = res;
      run.meta = meta;
      run.timing = timing;
      run.gate!.open(true);
    }
    entry.run = run;
    const lastTurn: LastTurn = {
      run,
      heard: continued && rewound ? `${continued.heard} ${heard}` : heard,
      leafBefore: early ? early.leafBefore : entry.session.sessionManager.getLeafId(),
      running: true,
    };
    entry.lastTurn = lastTurn;
    const started = Date.now();
    const w = { write: (s: string) => res.write(s) };

    const detach = () => {
      if (run.detached || res.writableEnded) return;
      this.releaseHold(run);
      run.detached = true;
      entry.lane.relabel("task");
      this.emitText(run, w, run.filter.flush());
      timing.detached = timing.now();
      send({
        t: "detached",
        task_id: run.taskId,
        timing,
        d: req.detach_message || "I'm on it. I'll let you know when it's done.",
        session_id: entry.session.sessionId,
      });
      res.end();
      this.tasks.set(run.taskId, { task_id: run.taskId, session_key: key, state: "running", started, seconds: 0 });
      this.log.info(`${key}: turn detached after ${Math.round((Date.now() - started) / 1000)}s as background task ${run.taskId}`);
      tr.detached = true;
      tr.task_id = run.taskId;
    };
    const taskTimeoutMs = Math.max(1, this.tuning.num("answer.task_timeout_min")) * 60_000;
    // Detach once the budget is used up while a tool works (a model that is only slow is waited for longer), but
    // never in the middle of a sentence that is being streamed
    const timer = setInterval(() => {
      const now = Date.now();
      if (
        !run.aborted &&
        shouldDetach({
          now,
          started,
          budgetMs,
          lastTextAt: run.lastTextAt,
          toolsRunning: run.toolsRunning ?? 0,
          slowFactor: this.tuning.num("answer.slow_factor"),
          midSentenceMs: this.tuning.num("answer.mid_sentence_s") * 1000,
        })
      ) {
        detach();
      }
      // A background task must never run forever (e.g. a model going round in circles with its tools)
      if (run.detached && !run.timedOut && now - started > taskTimeoutMs) {
        run.timedOut = true;
        this.log.info(`${key}: background task stopped after ${this.tuning.num("answer.task_timeout_min")} min`);
        void entry.session.abort();
      }
    }, 250);

    res.on("close", () => {
      if (!run.detached && !res.writableFinished && entry.run === run) {
        this.log.info(`${key}: client went away, aborting`);
        run.abandoned = true;
        run.aborted ??= "aborted";
        run.cutAt ??= Date.now();
        void entry.session.abort();
      }
    });

    let error: string | undefined;
    let answer = "";
    let emptyRetries = 0;
    try {
      error = early ? await early.done : await this.promptIn(entry, prompt);
      if (early && !error) error = failureOf(entry.session.messages);
      answer = answerSince(entry.session.messages, run.startIndex);
      // an empty answer is asked for again (answer.empty_retries), then a short fallback is said (#16)
      const empty = () => saysNothing(toSpeech(answer)) && !(quietAllowed && saysNothing(answer) && answer.trim());
      while (!error && !run.aborted && run.notForMe === undefined && empty() && emptyRetries < this.tuning.num("answer.empty_retries")) {
        emptyRetries++;
        this.log.info(`${key}: empty answer, asking again (${emptyRetries})`);
        error = await this.promptIn(entry, this.decorate(entry, EMPTY_RETRY_NOTE));
        answer = answerSince(entry.session.messages, run.startIndex);
      }
    } finally {
      clearInterval(timer);
      entry.run = undefined;
      entry.lastUsed = Date.now();
      lastTurn.running = false;
      lastTurn.finishedAt = Date.now();
      lastTurn.leafAfter = entry.session.sessionManager.getLeafId();
      if (run.notForMe === undefined && filtered.speaker?.id) entry.speakers.add(filtered.speaker.id);
      if (run.aborted || run.abandoned) {
        error ??= "aborted";
      }
      // the answer was cut off: the next prompt says so, and how much was heard (#7)
      const cutWhy: CutWhy | undefined = run.aborted ?? (error && run.sent.trim() ? "error" : undefined);
      if (cutWhy && cutWhy !== "continued" && !run.detached) {
        entry.cutOff = {
          why: cutWhy,
          sent: run.sent,
          heardChars: heardChars(run.sent, run.firstTextAt, run.cutAt ?? Date.now(), cps),
          at: Date.now(),
        };
        tr.aborted = { why: cutWhy, heard_chars: entry.cutOff.heardChars };
      }
      if (!cutWhy && !run.detached) entry.lastAnswer = { text: run.sent, firstTextAt: run.firstTextAt };
      else if (cutWhy) entry.lastAnswer = undefined;
      release();
    }
    entry.userTurns++;
    if (emptyRetries) tr.empty_retry = emptyRetries;
    if (run.timedOut) error = `it was still not done after ${this.tuning.num("answer.task_timeout_min")} minutes, so I stopped it`;

    if (!run.detached && run.notForMe !== undefined) {
      // not said to pi: its remark (or nothing), then the voice device listens for someone it knows
      this.log.info(`${key}: not meant for the assistant${run.notForMe ? `, remark: "${run.notForMe}"` : ", stays quiet"}`);
      if (run.notForMe) send({ t: "text", d: toSpeech(run.notForMe) });
      timing.done = timing.now();
      send({ t: "done", screened: run.notForMe ? "noise" : "listen", session_id: entry.session.sessionId, timing });
      res.end();
      this.traceTurn(tr, timing, "noise");
      return;
    }
    if (!run.detached) {
      this.releaseHold(run);
      if (!res.writableEnded) this.emitText(run, w, run.filter.flush());
      if (run.aborted === "continued") {
        // the request that continues it answers both parts
        timing.done = timing.now();
        if (!res.writableEnded) {
          send({ t: "done", session_id: entry.session.sessionId, timing, continued: true });
          res.end();
        }
        this.traceTurn(tr, timing, "continued");
        return;
      }
      if (error && !res.writableEnded) send({ t: "error", message: error });
      const quiet = quietAllowed && saysNothing(answer) && !!answer.trim();
      if (!error && !quiet && saysNothing(toSpeech(answer)) && !res.writableEnded) {
        // still nothing to say: a short fallback, never silence
        this.emitText(run, w, toSpeech(req.empty_message || EMPTY_FALLBACK));
        tr.empty = true;
      }
      if (quiet) control = "listen";
      const pEnd = await ending;
      if (pEnd !== undefined) tr.end_p = pEnd;
      const end = pEnd !== undefined && pEnd >= this.tuning.num("conversation.end_p");
      if (end) {
        control = "end";
        this.log.info(`${key}: the speaker ends the conversation (${pEnd.toFixed(2)})`);
      }
      timing.done = timing.now();
      tr.control = control;
      tr.answer = run.sent.trim() || undefined;
      if (!res.writableEnded) {
        send({ t: "done", session_id: entry.session.sessionId, timing, ...(end ? { end: true } : {}), ...(control ? { control } : {}) });
        res.end();
      }
      if (end) this.conversationEnded(entry, "ended");
      this.log.info(`${key}: turn ${error ? `failed (${error})` : "done"}: ${timingLine(timing)}`);
      this.traceTurn(tr, timing, error ? (run.aborted ? "interrupted" : "error") : tr.empty ? "empty" : control === "end" ? "ended" : "answered");
      return;
    }
    await this.publishTask(entry, key, run.taskId, answer, error, started, meta, req);
    timing.done = timing.now();
    this.log.info(`${key}: background task ${run.taskId} ${error ? `failed (${error})` : "done"}: ${timingLine(timing)}`);
    tr.answer = toSpeech(answer) || undefined;
    this.traceTurn(tr, timing, "detached");
  }

  /**
   * A request that came while its conversation was busy, answered as a turn of its own once the conversation is free
   * (never mixed into another answer: #10, #11). Its answer is published like a background task's.
   */
  private async followUp(
    entry: Entry,
    key: string,
    taskId: string,
    makePrompt: () => Promise<string>,
    meta: Run["meta"],
    req: TurnRequest,
  ): Promise<void> {
    const started = Date.now();
    let answer = "";
    let error: string | undefined;
    try {
      const r = await this.runOwn(entry, "task", makePrompt, {
        taskId,
        limitMs: Math.max(1, this.tuning.num("answer.task_timeout_min")) * 60_000,
        onStart: () => {
          const t = this.tasks.get(taskId);
          if (t) {
            t.state = "running";
            t.started = Date.now();
          }
        },
      });
      answer = r.answer;
      error = r.error;
      if (!error && !r.run.notForMe) entry.lastAnswer = undefined;
      entry.userTurns++;
    } catch (err) {
      error = (err as Error).message;
    }
    await this.publishTask(entry, key, taskId, answer, error, started, meta, req, true);
    this.trace.add("agent.turn", {
      session: key,
      session_id: entry.session.sessionId,
      thread: entry.thread,
      conversation_id: meta.conversation_id,
      satellite: meta.satellite_id ?? undefined,
      task_id: taskId,
      followup: true,
      answer: toSpeech(answer) || undefined,
      outcome: error ? "error" : "answered",
    });
  }

  /** A background task's result (or a follow-up's), from its own messages, on the event stream */
  private async publishTask(
    entry: Entry,
    key: string,
    taskId: string,
    answer: string,
    error: string | undefined,
    started: number,
    meta: Run["meta"],
    req: TurnRequest,
    followup = false,
  ): Promise<void> {
    let speech = error ? "" : toSpeech(answer);
    if (!error && saysNothing(speech)) speech = toSpeech(req.empty_message || EMPTY_FALLBACK);
    const extra = error ? { thread: entry.thread, expects_answer: false } : await this.noticeFields(entry, speech);
    this.events.publish({
      t: error ? "task_failed" : "task_done",
      task_id: taskId,
      session_key: key,
      session_id: entry.session.sessionId,
      ...meta,
      // the device of the conversation's latest request (#18)
      satellite_id: entry.satellite_id ?? meta.satellite_id,
      device_id: entry.device_id ?? meta.device_id,
      conversation_id: this.conversationIdOf(key, entry) ?? meta.conversation_id,
      person: entry.person,
      open_conversation_id: this.openId(entry),
      // the request that started it counts: quiet since then, unless another one came meanwhile
      quiet_s: quietSeconds(entry.lastRequest),
      text: error ? undefined : speech,
      error,
      seconds: Math.round((Date.now() - started) / 1000),
      ...(followup ? { followup: true } : {}),
      ...extra,
    });
    const task = this.tasks.get(taskId);
    if (task) {
      task.state = error ? "failed" : "done";
      task.error = error;
      task.text = error ? undefined : speech;
      task.seconds = Math.round((Date.now() - started) / 1000);
    }
  }
  /**
   * Was the text meant for the assistant? A classifier question (see screen.ts), else one short text verdict from
   * the chat model. Nothing goes into the session. Any failure lets the turn through.
   */
  private async screen(entry: Entry, req: TurnRequest, text: string): Promise<ScreenVerdict> {
    const model = entry.session.model;
    if (!model) return { verdict: "talk" };
    const cwd = req.cwd ? path.resolve(req.cwd.replace(/^~(?=$|\/)/, os.homedir())) : this.cfg.cwd;
    const input: ScreenInput = {
      stage: req.screen!,
      text,
      language: req.language,
      persona: loadAssistantPrompt(cwd, getAgentDir()).text,
      previous: req.screen_previous,
      voice: speakerKind(text),
      media: req.media,
    };
    // a voice it knows by name talks to it (the classifier is for the TV, the radio, unknown voices)
    if (input.voice === "known") {
      this.log.info("noise screening: a known voice, let through");
      return { verdict: "talk" };
    }
    // The first words after a wake word, in a voice it does not know, with nothing playing that could have woken it:
    // let through, so the assistant asks who is speaking (unknownSpeakerNote) instead of staying silent
    if (input.stage === "first" && input.voice === "unknown" && !input.media?.length) {
      this.log.info("noise screening: an unknown voice and nothing playing, let through to ask who it is");
      return { verdict: "talk" };
    }
    const modelRuntime = await this.runtime();
    const textVerdict = this.cfg.screenModel?.trim() === "text";
    const classifier = textVerdict
      ? undefined
      : await this.screenClassifier(modelRuntime, model).catch((err) => {
          this.log.error(`noise screening: ${(err as Error).message}`);
          return undefined;
        });
    // optional: without a classifier (no TypeSafe key, no PI_BRIDGE_SCREEN_MODEL) every turn goes through
    if (!classifier && !textVerdict) return { verdict: "talk" };
    try {
      if (classifier) {
        const r = await modelRuntime.classify(classifier, classifierContext(input), { signal: AbortSignal.timeout(10_000) });
        if (r.stopReason !== "stop") throw new Error(r.errorMessage || r.stopReason);
        const answer = r.answers.meant;
        if (answer?.type !== "bool") throw new Error("the classifier gave no answer");
        const probability = answer.probability;
        this.log.info(`noise screening (${classifier.provider}/${classifier.id}): meant for the assistant ${probability.toFixed(2)}`);
        // an unknown voice answering a remark about the TV is most likely the TV again (unless nothing plays)
        const nothingPlays = input.media !== undefined && input.media.length === 0;
        const threshold =
          input.stage === "retry" && input.voice === "unknown" && !nothingPlays
            ? Math.max(this.tuning.num("conversation.meant_p"), this.tuning.num("conversation.meant_unknown_retry_p"))
            : this.tuning.num("conversation.meant_p");
        if (probability >= threshold) return { verdict: "talk", probability };
        if (input.stage === "retry") return { verdict: "noise", probability };
        const remark = await this.remark(modelRuntime, model, input);
        return remark === QUIET ? { verdict: "noise", probability, quiet: true } : { verdict: "noise", probability, remark };
      }
      const msg = await modelRuntime.completeSimple(
        model,
        { systemPrompt: screenPrompt(input), messages: [{ role: "user", content: screenMessage(input), timestamp: Date.now() }] },
        { maxTokens: 120, signal: AbortSignal.timeout(20_000) },
      );
      if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage || msg.stopReason);
      return parseVerdict(msg.content.map((c) => (c.type === "text" ? c.text : "")).join(""), input.stage);
    } catch (err) {
      this.log.error(`noise screening failed, letting the turn through: ${(err as Error).message}`);
      return { verdict: "talk" };
    }
  }

  /**
   * The classifier for noise screening: PI_BRIDGE_SCREEN_MODEL, else TypeSafe's Jev when a TypeSafe API key is set,
   * else none (no screening).
   */
  private async screenClassifier(
    modelRuntime: ModelRuntime,
    chat: Model<Api>,
  ): Promise<ClassifierModel<ClassifierApi> | undefined> {
    const find = (provider: string, id: string) => modelRuntime.getModelOfType("classifier", provider, id);
    const spec = this.cfg.screenModel?.trim();
    if (spec) {
      if (spec === "text" || spec === "off") return undefined;
      const slash = spec.indexOf("/");
      const [provider, id] = slash > 0 ? [spec.slice(0, slash), spec.slice(slash + 1)] : [chat.provider, spec];
      let found = find(provider, id);
      const router = llamaRouter();
      if (!found && provider === "llama.cpp" && router) {
        // a classifier model on the router is listed once it is loaded
        const done = await ensureRouterModel(router, `llama.cpp/${id}`);
        if (done) this.log.info(done);
        await this.refreshModels(modelRuntime);
        found = find(provider, id);
      }
      if (!found) throw new Error(`classifier model "${spec}" not found (PI_BRIDGE_SCREEN_MODEL)`);
      return found;
    }
    if (modelRuntime.hasConfiguredAuth("typesafe")) return find("typesafe", "jev-latest");
    return undefined;
  }

  /** The chat model's sarcastic remark about what it heard (thinking off); undefined when that fails */
  /** The remark about background noise; QUIET when the assistant chose to say nothing */
  private async remark(modelRuntime: ModelRuntime, model: Model<Api>, input: ScreenInput): Promise<string | undefined> {
    try {
      const msg = await modelRuntime.completeSimple(
        model,
        { systemPrompt: remarkPrompt(input), messages: [{ role: "user", content: remarkMessage(input), timestamp: Date.now() }] },
        { maxTokens: 100, signal: AbortSignal.timeout(15_000) },
      );
      if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(msg.errorMessage || msg.stopReason);
      const said = msg.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return isQuiet(said) ? QUIET : cleanRemark(said);
    } catch (err) {
      this.log.error(`noise remark failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * One throwaway turn with the same system prompt and tools as real turns, so the model server has that long
   * prompt cached (it is the same for every session: nothing from the request is in it): otherwise the
   * first question after a restart waits for the whole prompt to be processed.
   */
  async warmUp(): Promise<void> {
    if (!this.cfg.warmup || this.warming) return;
    this.warming = true;
    const started = Date.now();
    let entry: Entry | undefined;
    try {
      entry = await this.entry(WARMUP_KEY, {});
      const session = entry.session;
      // The model may still be loading (llama.cpp router): a failed attempt is retried, and only a real answer
      // counts, so the warm-up never runs on in the background next to the first real question
      for (let attempt = 1; ; attempt++) {
        let error: string | undefined;
        try {
          await session.prompt("This is a warm-up message. Reply with just: OK", { expandPromptTemplates: false });
          await session.waitForIdle();
          while (!session.isIdle) await new Promise((r) => setTimeout(r, 200));
          const lastMsg = session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string };
          if (lastMsg?.role === "assistant" && (lastMsg.stopReason === "error" || lastMsg.stopReason === "aborted")) {
            error = lastMsg.errorMessage || lastMsg.stopReason;
          }
        } catch (err) {
          error = (err as Error).message;
        }
        if (!error) break;
        if (attempt >= 5 || Date.now() - started > 300_000) throw new Error(error);
        this.log.info(`warm-up attempt ${attempt} failed (${error}); retrying`);
        await new Promise((r) => setTimeout(r, 3000));
      }
      this.log.info(`warm-up done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (err) {
      this.log.error("warm-up failed", (err as Error).message);
    } finally {
      if (entry) this.dispose(WARMUP_KEY, entry);
      this.warming = false;
      this.warmedUp = true;
    }
  }

  /**
   * Whether the assistant answers without a long wait: the warm-up has finished, and the model is loaded on the
   * llama.cpp router (if one is used). When the router has unloaded the model (or was restarted), this starts a
   * new warm-up. Voice satellites show "loading" while ready is false.
   */
  private async readiness(): Promise<{ ready: boolean; loading?: string }> {
    const warmupApplies = this.cfg.warmup && this.mode === "headless";
    const router = llamaRouter();
    let model: string | undefined;
    if (router && this.cfg.model) {
      try {
        const models = await router.list();
        const id = routerModelId(this.cfg.model, models.map((m) => m.id));
        const status = models.find((m) => m.id === id)?.status;
        if (id && status !== "loaded" && status !== "sleeping") model = `the model is ${status ?? "not loaded"}`;
      } catch {
        model = "the model server is not reachable";
      }
    }
    if (model && warmupApplies && !this.warming && model !== "the model server is not reachable") {
      void this.warmUp(); // loads the model and fills the prompt cache again
    }
    if (model) return { ready: false, loading: model };
    if (warmupApplies && (this.warming || !this.warmedUp)) return { ready: false, loading: "warming up" };
    return { ready: true };
  }

  private rememberForWarmup(req: TurnRequest): void {
    const want = JSON.stringify({ language: req.language, time_zone: this.haTimeZone });
    try {
      if (fs.existsSync(warmupFile()) && fs.readFileSync(warmupFile(), "utf8") === want) return;
      fs.writeFileSync(warmupFile(), want);
    } catch {
      // only an optimisation
    }
  }

  /** Status of a background task: running, done or failed; undefined when unknown (or long forgotten) */
  task(id: string): TaskStatus | undefined {
    const now = Date.now();
    for (const [tid, t] of this.tasks) {
      if (t.state !== "running" && t.state !== "queued" && now - t.started - t.seconds * 1000 > 3_600_000) this.tasks.delete(tid);
    }
    const t = this.tasks.get(id);
    if (!t) return undefined;
    if (t.state === "running" || t.state === "queued") {
      t.seconds = Math.round((now - t.started) / 1000);
      // waiting for its turn counts as running for Home Assistant
      return { ...t, state: "running" };
    }
    return t;
  }

  /** Stop whatever a session is doing; an answer stopped there gets the cut-off note (#7) */
  async abort(key: string): Promise<boolean> {
    const p = this.entries.get(key);
    const e = p && (await p.catch(() => undefined));
    if (!e) return false;
    if (e.run && !e.run.aborted) {
      e.run.aborted = "stopped";
      e.run.cutAt = Date.now();
    }
    await e.session.abort();
    return true;
  }
}

// ------------------------------------------------------------------------------------------------ http

function authorized(req: http.IncomingMessage, token: string): boolean {
  const h = req.headers.authorization ?? "";
  const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error("body too large");
  }
  return body ? JSON.parse(body) : {};
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The client's address, without the IPv4-in-IPv6 prefix */
function clientAddress(req: http.IncomingMessage): string {
  return (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

/** Whether an address is one of this machine's own (its loopback or any of its interfaces) */
export function isOwnAddress(address: string, interfaces = os.networkInterfaces()): boolean {
  if (!address) return false;
  if (address === "::1" || address.startsWith("127.")) return true;
  return Object.values(interfaces).some((list) => (list ?? []).some((i) => i.address.replace(/^::ffff:/, "") === address));
}

export function createServer(cfg: BridgeConfig, bridge: Bridge, log: Logger = consoleLogger): http.Server {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://bridge");
    const json = (code: number, obj: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (!authorized(req, cfg.token)) return json(401, { error: "unauthorized" });
      const from = clientAddress(req);
      if (cfg.refuseLocal && url.pathname !== "/v1/health" && isOwnAddress(from)) {
        // the assistant's own shell (it runs on this machine) talking to its own bridge: never a person
        log.info(`refused ${req.method} ${url.pathname} from this machine (${from}): only clients elsewhere may ask`);
        return json(403, { error: "requests from the bridge's own machine are refused" });
      }
      if (req.method === "GET" && url.pathname === "/v1/health") return json(200, await bridge.health());
      if (req.method === "POST" && url.pathname === "/v1/turn") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) return json(400, { error: "text is required" });
        // where a request comes from must always be known: a conversation, a thread or a session
        if (!str(body.session_key) && !str(body.thread) && !str(body.conversation_id)) {
          log.info(`refused a turn from ${from} without a conversation, thread or session: "${body.text.slice(0, 60)}"`);
          return json(400, { error: "conversation_id, thread or session_key is required" });
        }
        body.from = from;
        return await bridge.turn(body, res);
      }
      if (req.method === "POST" && url.pathname === "/v1/turn-check") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) return json(400, { error: "text is required" });
        const p = await bridge.turnCheck(body.text, Number(body.silence_ms) || 0);
        return p === undefined ? json(404, { error: "no classifier (TypeSafe key or PI_BRIDGE_SCREEN_MODEL)" }) : json(200, { complete: p });
      }
      if (req.method === "POST" && url.pathname === "/v1/interrupt-check") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) return json(400, { error: "text is required" });
        const p = await bridge.interruptCheck(body.text, String(body.assistant_said ?? ""));
        return p === undefined ? json(404, { error: "no classifier (TypeSafe key or PI_BRIDGE_SCREEN_MODEL)" }) : json(200, { interrupt: p });
      }
      if (req.method === "POST" && url.pathname === "/v1/decide") {
        let d;
        try {
          d = parseDecide(await readJson(req));
        } catch (err) {
          return json(400, { error: (err as Error).message });
        }
        const r = await bridge.decide(d);
        return r === undefined ? json(404, { error: "no decision model (TypeSafe key or PI_BRIDGE_SCREEN_MODEL)" }) : json(200, r);
      }
      if (req.method === "POST" && url.pathname === "/v1/prepare") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) return json(400, { error: "text is required" });
        const turn = Number.isInteger(body.turn) ? Number(body.turn) : undefined;
        return json(200, { started: await bridge.prepare(body.text.trim(), turn) });
      }
      if (req.method === "POST" && url.pathname === "/v1/interruptions") {
        const body = await readJson(req);
        if (typeof body.text !== "string" || !body.text.trim()) return json(400, { error: "text is required" });
        const key = await bridge.noteInterruption({
          who: str(body.who),
          text: body.text,
          heard_part: str(body.heard_part),
          session_key: str(body.session_key),
          thread: str(body.thread),
          conversation_id: str(body.conversation_id),
          satellite_id: str(body.satellite_id) ?? str(body.satellite),
        });
        return json(200, { ok: true, ...(key ? { session_key: key } : {}) });
      }
      if (url.pathname === "/v1/tuning") {
        if (req.method === "GET") return json(200, bridge.tuning.current);
        if (req.method === "POST") {
          try {
            return json(200, bridge.applyTuning(await readJson(req)));
          } catch (err) {
            return json(400, { ok: false, error: (err as Error).message });
          }
        }
      }
      if (req.method === "GET" && url.pathname === "/v1/trace") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return json(200, bridge.trace.since(Number.isFinite(since) ? since : 0));
      }
      if (req.method === "POST" && url.pathname === "/v1/prompt") {
        const body = await readJson(req);
        try {
          return json(200, await bridge.runPrompt(body));
        } catch (err) {
          return json(400, { error: (err as Error).message });
        }
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/tasks/")) {
        const task = bridge.task(decodeURIComponent(url.pathname.slice("/v1/tasks/".length)));
        return task ? json(200, task) : json(404, { error: "unknown task" });
      }
      if (req.method === "POST" && url.pathname === "/v1/abort") {
        const body = await readJson(req);
        return json(200, { aborted: await bridge.abort(String(body.session_key ?? "")) });
      }
      if (req.method === "GET" && url.pathname === "/v1/events") {
        res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
        const since = url.searchParams.has("since") ? Number(url.searchParams.get("since")) : bridge.events.lastId;
        const detail = ["1", "true"].includes(url.searchParams.get("detail") ?? "");
        bridge.events.attach(res, Number.isFinite(since) ? since : bridge.events.lastId, detail);
        res.write(`${JSON.stringify({ t: "hello", last_id: bridge.events.lastId })}\n`);
        return;
      }
      return json(404, { error: "not found" });
    } catch (err) {
      log.error("request failed", err);
      if (!res.headersSent) json(500, { error: (err as Error).message });
      else res.end();
    }
  });
}

export interface RunningBridge {
  bridge: Bridge;
  server: http.Server;
  url: string;
  stop(): Promise<void>;
}

/** Start the HTTP server. Rejects when the port is taken. */
export function startBridge(cfg: BridgeConfig, log: Logger = consoleLogger, mode = "headless"): Promise<RunningBridge> {
  // the assistant's shell commands inherit this process's environment: no bridge token in it
  hideSecrets();
  const bridge = new Bridge(cfg, log, mode);
  const server = createServer(cfg, bridge, log);
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      void bridge.close();
      reject(err);
    });
    server.listen(cfg.port, cfg.host, () => {
      const host = cfg.host === "0.0.0.0" || cfg.host === "::" ? os.hostname() : cfg.host;
      log.info(`${BRIDGE_VERSION} (pi ${PI_VERSION}) listening on ${cfg.host}:${cfg.port}, cwd ${cfg.cwd}`);
      void bridge
        .health()
        .then((h) => log.info(`model ${h.model}${h.warning ? `. WARNING: ${h.warning}` : ""}`))
        .then(() => (mode === "headless" ? bridge.warmUp() : undefined));
      resolve({
        bridge,
        server,
        url: `http://${host}:${cfg.port}`,
        stop: async () => {
          server.closeAllConnections();
          await new Promise<void>((r) => server.close(() => r()));
          await bridge.close();
          log.info("stopped");
        },
      });
    });
  });
}
