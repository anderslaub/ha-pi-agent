/**
 * The bridge's part of the conversation trace (the contract: kattio-va docs/contracts/trace.md). Each event is a
 * JSON object with `t` (epoch ms), `type`, `seq` and `tuning` (the hash in effect), plus the ids it knows
 * (`thread`, `conversation_id`, `satellite`, `session`, `job`). The last 2000 are kept in memory for
 * `GET /v1/trace?since=<seq>` (`{"seq": <last>, "events": [...]}`), and each is appended to a daily file
 * (`<dir>/YYYY-MM-DD.jsonl`, deleted after `trace.keep_d` days).
 *
 * Types written here: `agent.turn` (one per request answered) and `agent.job` (a background job reported).
 * With `trace.text` false, the words (what was heard, what was answered) are left out.
 */
import fs from "node:fs";
import path from "node:path";

export interface TraceEvent {
  t: number;
  type: string;
  seq: number;
  tuning: string;
  [k: string]: unknown;
}

/** Fields that hold what someone said or what the assistant answered */
const TEXT_FIELDS = ["text", "heard", "answer", "readings_text", "prompt"];

const KEEP = 2000;

export class TraceLog {
  private events: TraceEvent[] = [];
  private seq = 0;
  private readonly dir?: string;
  private lastExpiry = 0;
  /** the tuning hash, whether words go in, and how many days files are kept (read at each event) */
  private readonly settings: () => { hash: string; text: boolean; keepDays: number };

  constructor(dir: string | undefined, settings: () => { hash: string; text: boolean; keepDays: number }) {
    this.dir = dir;
    this.settings = settings;
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** Record an event (its `t`, `seq` and `tuning` are added) */
  add(type: string, fields: Record<string, unknown>, now = Date.now()): TraceEvent {
    const s = this.settings();
    const ev: TraceEvent = { t: now, type, seq: ++this.seq, tuning: s.hash };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || k === "t" || k === "type" || k === "seq" || k === "tuning") continue;
      if (!s.text && TEXT_FIELDS.includes(k)) continue;
      ev[k] = v;
    }
    this.events.push(ev);
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    this.write(ev, s.keepDays, now);
    return ev;
  }

  /** The events after `since` */
  since(since: number): { seq: number; events: TraceEvent[] } {
    return { seq: this.seq, events: this.events.filter((e) => e.seq > since) };
  }

  private write(ev: TraceEvent, keepDays: number, now: number): void {
    if (!this.dir) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(path.join(this.dir, `${new Date(now).toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify(ev)}\n`);
      if (now - this.lastExpiry > 3600_000) {
        this.lastExpiry = now;
        expireTraceFiles(this.dir, keepDays, now);
      }
    } catch {
      // the trace is for diagnosis: never a reason for a turn to fail
    }
  }
}

/** Delete daily trace files older than keepDays (0: keep them all). Returns the names deleted. */
export function expireTraceFiles(dir: string, keepDays: number, now = Date.now()): string[] {
  if (!(keepDays > 0)) return [];
  const cutoff = new Date(now - keepDays * 86_400_000).toISOString().slice(0, 10);
  const gone: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return gone;
  }
  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (m && m[1] < cutoff) {
      fs.rmSync(path.join(dir, name), { force: true });
      gone.push(name);
    }
  }
  return gone;
}
