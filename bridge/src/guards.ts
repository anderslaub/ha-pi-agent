/**
 * Small rules the bridge keeps for the assistant, apart from the server so they can be tested:
 * - when a turn goes on in the background (shouldDetach)
 * - long-term memory is only added to, never replaced (memoryGuard)
 * - what the assistant is waiting for, in front of each of its turns (waitingNote)
 */

/** A turn goes on in the background once it has run longer than the reply budget, while a tool works (a search,
 *  a script: what takes long). A model that is only slow to start or still talking is waited for, up to
 *  `slowFactor` times the budget, and never cut in the middle of a sentence. */
export function shouldDetach(s: {
  now: number;
  started: number;
  budgetMs: number;
  lastTextAt: number;
  toolsRunning: number;
  /** tuning answer.slow_factor */
  slowFactor?: number;
  /** tuning answer.mid_sentence_s, in ms */
  midSentenceMs?: number;
}): boolean {
  const ran = s.now - s.started;
  if (ran <= s.budgetMs || s.now - s.lastTextAt <= (s.midSentenceMs ?? 1500)) return false;
  return s.toolsRunning > 0 || ran > s.budgetMs * (s.slowFactor ?? 3);
}

const MEMORY_FILE = /(^|[\\/])memory[\\/]MEMORY\.md$/i;

/**
 * Why a tool call would replace the long-term memory (and is refused), or undefined. The pi-memory package's
 * memory_write with mode "overwrite" on long_term, and writing or editing memory/MEMORY.md as a file, replace
 * what is there: one bad call forgets everything the assistant knows about the home.
 */
export function memoryGuard(toolName: string, input: Record<string, unknown> | undefined): string | undefined {
  const i = input ?? {};
  if (toolName === "memory_write") {
    const target = String(i.target ?? "long_term").toLowerCase();
    const mode = String(i.mode ?? "append").toLowerCase();
    if (target.replace(/[-\s]/g, "_") === "long_term" && mode !== "append") {
      return (
        "Long-term memory is only added to here, never replaced: use mode \"append\". To change or drop something " +
        "you noted before, append the correction (\"... no longer true: ...\")."
      );
    }
    return undefined;
  }
  if (toolName === "write" || toolName === "edit") {
    const p = String(i.path ?? i.file_path ?? "");
    if (MEMORY_FILE.test(p)) {
      return "MEMORY.md is your long-term memory: add to it with memory_write (mode \"append\"), never as a file.";
    }
  }
  return undefined;
}

export interface WaitingJob {
  id: string;
  type: string;
  status: string;
  task: string;
  created: number;
  started?: number;
  finished?: number;
  /** its end was handed over (pi-hamsters sets it once the report was delivered) */
  reported?: boolean;
  /** given up (ended unreported too long ago): never reported */
  dropped?: string;
  origin?: { sessionId?: string; sessionFile?: string };
}

export interface WaitingTask {
  session_key: string;
  state: string;
  started: number;
  tool?: string;
}

const mins = (ms: number) => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
const short = (t: string, n = 90) => {
  const one = t.replace(/\s+/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

const FINISHED = ["done", "failed", "cancelled", "lost"];

/** This conversation's session (its id, its file) */
export interface WaitingSession {
  key: string;
  sessionId?: string;
  sessionFile?: string;
  /** jobs whose report the bridge is handing over right now */
  reporting?: ReadonlySet<string>;
}

/**
 * "[Waiting for: ...]": this conversation's own work that is on its way, so the assistant never starts on it again:
 * hamsters it sent that are queued or running, those that are done but whose report has not reached it yet, and
 * its own answer still working in the background. Other conversations' work is not its business. Empty when there
 * is nothing.
 */
export function waitingNote(jobs: WaitingJob[], tasks: WaitingTask[], session: WaitingSession, now: number): string {
  const parts: string[] = [];
  const ours = (j: WaitingJob) =>
    (!!session.sessionId && j.origin?.sessionId === session.sessionId) ||
    (!!session.sessionFile && j.origin?.sessionFile === session.sessionFile);
  for (const j of jobs) {
    if (!ours(j)) continue;
    if (j.status === "running" || j.status === "queued") {
      const since = mins(now - (j.started ?? j.created));
      parts.push(`hamster ${j.type} (job ${j.id}, ${j.status} ${since}): "${short(j.task)}"`);
    } else if (FINISHED.includes(j.status) && ((!j.reported && !j.dropped) || session.reporting?.has(j.id))) {
      parts.push(`hamster ${j.type} (job ${j.id}, ${j.status}; its report is on its way to you): "${short(j.task)}"`);
    }
  }
  for (const t of tasks) {
    if (t.state !== "running" || t.session_key !== session.key) continue;
    parts.push(`your own earlier answer, still working in the background (${mins(now - t.started)}${t.tool ? `, now: ${short(t.tool, 60)}` : ""})`);
  }
  if (!parts.length) return "";
  return `[Waiting for: ${parts.join("; ")}. These are on their way: you are told when each is done, so don't do them again or wait for them.]`;
}

/** What the assistant reads about the shell: a last resort it asks for, never a first choice */
export const SHELL_DESCRIPTION =
  "Run a shell command on the assistant's server. NOT for the house: lights, switches, sensors and everything in " +
  "Home Assistant go through the Home Assistant tools (or a hamster), never the shell, curl or Home Assistant's API. " +
  "Never use this tool unless the person explicitly asked you to use the shell for this task. Otherwise, first ask " +
  "them whether you may use the shell for this specific task, say in a few words what for, and wait for their yes. " +
  "Ask again for every new task: a yes covers only the task it was given for. Never use it to look for tokens, " +
  "passwords or settings files, or to call the assistant's own bridge.";

/** pi's shell tool with the assistant's description (the same name replaces the built-in one) */
export function guardedShell<T extends { description: string; promptSnippet?: string; promptGuidelines?: string[] }>(tool: T): T {
  return {
    ...tool,
    description: `${SHELL_DESCRIPTION} ${tool.description}`,
    promptSnippet: "Run a shell command, only after the person said yes to it for this task",
    promptGuidelines: [
      "Use bash only when the person explicitly asked for the shell, or said yes when you asked for this task; ask again for every new task.",
      "Never use bash for the house (lights, sensors, Home Assistant): use the Home Assistant tools or a hamster.",
    ],
  };
}
