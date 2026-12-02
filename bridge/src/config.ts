/**
 * Bridge settings: ~/.pi/agent/va-bridge.json, overridden by PI_BRIDGE_* environment variables.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface BridgeConfig {
  host: string;
  port: number;
  token: string;
  cwd: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  idleMinutes: number;
  defaultBudgetS: number;
  /** a background task that runs longer than this is stopped (and reported as failed) */
  taskTimeoutMinutes: number;
  /** run one throwaway turn at startup, so the model server has the long prompt cached before the first question */
  warmup: boolean;
  /**
   * Noise screening (screen.ts): the classifier model that judges whether speech was meant for the assistant,
   * e.g. a typesafe decision model on the llama.cpp router. Default: the chat model itself.
   */
  screenModel?: string;
  /** below this probability of "meant for the assistant" the speech counts as background noise */
  screenThreshold: number;
  /** ... for an unknown voice answering the assistant's remark about background noise (most likely the TV again) */
  screenUnknownThreshold: number;
  /**
   * IANA time zone for the assistant's sense of time (the time, dates in its notes, wake-ups). Unset: Home
   * Assistant's time zone (sent with each turn), else the host's.
   */
  timezone?: string;
  /** short-term memory: a note about recent conversations, rewritten after each one (memory.ts) */
  memory: boolean;
  /** where that note is kept */
  memoryFile: string;
  /** a conversation counts as over after this long without a message, and is then summarized */
  summaryAfterMinutes: number;
  /** past dates stay in the note's mini calendar this many days */
  memoryKeepDays: number;
  /** the wake-up tools (wakeups.ts) */
  wakeups: boolean;
  /** the send_message tool (notices.ts): pass a message on to someone, as a notification Home Assistant sends */
  messages: boolean;
  /**
   * The speaker recognition service (its base URL; the API is in voices.ts) behind a speech-to-text that labels
   * who is speaking: the voice tools (voice_learn ...) name voices there. Unset: no voice tools; labels in the
   * text are still used.
   */
  speakerIdUrl?: string;
  /** bearer token for the speaker recognition service, if it has one */
  speakerIdToken?: string;
  /** an unknown voice is asked who it is again after this many days (it was asked before, and did not say) */
  voiceAskAgainDays: number;
  /** the conversation tools (history.ts): past conversations can be searched, read and deleted */
  history: boolean;
  /** saved conversations (pi's session files) are deleted after this many days; 0: kept for ever */
  conversationKeepDays: number;
  /** extension only: start the bridge when an interactive pi starts */
  autostart: boolean;
  /** answers started before the speaker is done (POST /v1/prepare); off for a model server whose cache suffers
   *  from answers thrown away (hybrid models such as Qwen3.5/3.6 on llama.cpp). Tuning key answer.early. */
  earlyAnswers: boolean;
  /** refuse requests from this machine's own addresses (the assistant's shell runs here: it must never talk to
   *  its own bridge). On in the Docker setup, where the clients are always elsewhere. */
  refuseLocal: boolean;
}

/** What the settings file may contain (all optional) */
export interface ConfigFile {
  token?: string;
  host?: string;
  port?: number;
  cwd?: string;
  model?: string;
  thinking?: string;
  tools?: string[] | string;
  idleMinutes?: number;
  refuseLocal?: boolean;
  budgetSeconds?: number;
  taskTimeoutMinutes?: number;
  warmup?: boolean;
  screenModel?: string;
  screenThreshold?: number;
  screenUnknownThreshold?: number;
  timezone?: string;
  memory?: boolean;
  memoryFile?: string;
  summaryAfterMinutes?: number;
  memoryKeepDays?: number;
  wakeups?: boolean;
  messages?: boolean;
  speakerIdUrl?: string;
  speakerIdToken?: string;
  voiceAskAgainDays?: number;
  history?: boolean;
  conversationKeepDays?: number;
  autostart?: boolean;
  earlyAnswers?: boolean;
}

/** A number setting where 0 is a valid value */
const num = (env: string | undefined, file: number | undefined, def: number) =>
  env !== undefined && env !== "" ? Number(env) : file ?? def;

export const DEFAULT_CWD = "~/pi-va";

export function configPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, "va-bridge.json");
}

export function expandHome(p: string): string {
  const home = os.homedir();
  return path.resolve(p.replace(/^~(?=$|[/\\])/, home));
}

export function readConfigFile(file = configPath()): ConfigFile {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as ConfigFile;
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
}

function list(v: string[] | string | undefined): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const items = (Array.isArray(v) ? v : v.split(",")).map((t) => t.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

/** The token from the environment, once taken out of it (hideSecrets) */
let tokenFromEnv: string | undefined;

/**
 * Takes the bridge token out of this process's environment, so the assistant's shell commands (which inherit it)
 * can't read it and call the bridge themselves. loadConfig still finds it.
 */
export function hideSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (env.PI_BRIDGE_TOKEN) tokenFromEnv = env.PI_BRIDGE_TOKEN;
  delete env.PI_BRIDGE_TOKEN;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, file = configPath()): BridgeConfig {
  const f = readConfigFile(file);
  const token = env.PI_BRIDGE_TOKEN || f.token || (env === process.env ? tokenFromEnv : undefined) || "";
  if (token.length < 16) {
    throw new Error(
      `No bridge token. Run /va-bridge setup in pi, or set "token" in ${file} (or PI_BRIDGE_TOKEN) ` +
        "to a random string of at least 16 characters.",
    );
  }
  const cwd = expandHome(env.PI_BRIDGE_CWD || f.cwd || DEFAULT_CWD);
  return {
    host: env.PI_BRIDGE_HOST || f.host || "0.0.0.0",
    port: Number(env.PI_BRIDGE_PORT || f.port || 8787),
    token,
    cwd,
    model: env.PI_BRIDGE_MODEL || f.model || undefined,
    thinking: env.PI_BRIDGE_THINKING || f.thinking || undefined,
    tools: list(env.PI_BRIDGE_TOOLS || f.tools),
    idleMinutes: Number(env.PI_BRIDGE_IDLE_MINUTES || f.idleMinutes || 120),
    defaultBudgetS: Number(env.PI_BRIDGE_BUDGET_S || f.budgetSeconds || 15),
    taskTimeoutMinutes: Number(env.PI_BRIDGE_TASK_TIMEOUT_MIN || f.taskTimeoutMinutes || 10),
    warmup: env.PI_BRIDGE_WARMUP ? env.PI_BRIDGE_WARMUP !== "0" : f.warmup !== false,
    screenModel: env.PI_BRIDGE_SCREEN_MODEL || f.screenModel || undefined,
    screenThreshold: Number(env.PI_BRIDGE_SCREEN_THRESHOLD || f.screenThreshold || 0.3),
    screenUnknownThreshold: Number(env.PI_BRIDGE_SCREEN_UNKNOWN_THRESHOLD || f.screenUnknownThreshold || 0.8),
    timezone: env.PI_BRIDGE_TIMEZONE || f.timezone || undefined,
    memory: env.PI_BRIDGE_MEMORY ? env.PI_BRIDGE_MEMORY !== "0" : f.memory !== false,
    // in the workspace, so it can be read (and corrected) from the host
    memoryFile: expandHome(env.PI_BRIDGE_MEMORY_FILE || f.memoryFile || path.join(cwd, "short-term-memory.md")),
    summaryAfterMinutes: Number(env.PI_BRIDGE_SUMMARY_AFTER_MIN || f.summaryAfterMinutes || 1),
    memoryKeepDays: Number(env.PI_BRIDGE_MEMORY_KEEP_DAYS || f.memoryKeepDays || 3),
    wakeups: env.PI_BRIDGE_WAKEUPS ? env.PI_BRIDGE_WAKEUPS !== "0" : f.wakeups !== false,
    messages: env.PI_BRIDGE_MESSAGES ? env.PI_BRIDGE_MESSAGES !== "0" : f.messages !== false,
    speakerIdUrl: env.PI_BRIDGE_SPEAKER_ID_URL || f.speakerIdUrl || undefined,
    speakerIdToken: env.PI_BRIDGE_SPEAKER_ID_TOKEN || f.speakerIdToken || undefined,
    voiceAskAgainDays: num(env.PI_BRIDGE_VOICE_ASK_AGAIN_DAYS, f.voiceAskAgainDays, 30),
    history: env.PI_BRIDGE_HISTORY ? env.PI_BRIDGE_HISTORY !== "0" : f.history !== false,
    conversationKeepDays: num(env.PI_BRIDGE_CONVERSATION_KEEP_DAYS, f.conversationKeepDays, 30),
    autostart: env.PI_BRIDGE_AUTOSTART ? env.PI_BRIDGE_AUTOSTART === "1" : Boolean(f.autostart),
    // off unless asked for (the tuning contract's answer.early)
    earlyAnswers: env.PI_BRIDGE_EARLY_ANSWERS ? env.PI_BRIDGE_EARLY_ANSWERS !== "0" : f.earlyAnswers === true,
    refuseLocal: env.PI_BRIDGE_REFUSE_LOCAL ? env.PI_BRIDGE_REFUSE_LOCAL !== "0" : f.refuseLocal === true,
  };
}

/** Create the settings file with a fresh token if it has none. Returns the token and whether it was new. */
export function ensureToken(file = configPath()): { token: string; created: boolean; file: string } {
  const f = readConfigFile(file);
  if (f.token && f.token.length >= 16) return { token: f.token, created: false, file };
  const next: ConfigFile = {
    host: "0.0.0.0",
    port: 8787,
    cwd: DEFAULT_CWD,
    autostart: false,
    ...f,
    token: randomBytes(24).toString("hex"),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return { token: next.token!, created: true, file };
}

export function setConfigValue(key: keyof ConfigFile, value: unknown, file = configPath()): void {
  const f = readConfigFile(file) as Record<string, unknown>;
  f[key] = value;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(f, null, 2)}\n`, { mode: 0o600 });
}
