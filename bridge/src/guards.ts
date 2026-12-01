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
  slowFactor?: number;
}): boolean {
  const ran = s.now - s.started;
  if (ran <= s.budgetMs || s.now - s.lastTextAt <= 1500) return false;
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
  origin?: { sessionId?: string };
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

/**
 * "[Waiting for: ...]": the hamsters still out (queued or running) and this conversation's own work going on in
 * the background, so the assistant never starts on what is already on its way. Empty when there is nothing.
 */
export function waitingNote(jobs: WaitingJob[], tasks: WaitingTask[], key: string, sessionId: string | undefined, now: number): string {
  const parts: string[] = [];
  for (const j of jobs) {
    if (j.status !== "running" && j.status !== "queued") continue;
    const since = mins(now - (j.started ?? j.created));
    const where = j.origin?.sessionId && sessionId && j.origin.sessionId !== sessionId ? ", sent in another conversation" : "";
    parts.push(`hamster ${j.type} (job ${j.id}, ${j.status} ${since}${where}): "${short(j.task)}"`);
  }
  for (const t of tasks) {
    if (t.state !== "running" || t.session_key !== key) continue;
    parts.push(`your own earlier answer, still working in the background (${mins(now - t.started)}${t.tool ? `, now: ${short(t.tool, 60)}` : ""})`);
  }
  if (!parts.length) return "";
  return `[Waiting for: ${parts.join("; ")}. These are on their way: you are told when each is done, so don't do them again or wait for them.]`;
}
