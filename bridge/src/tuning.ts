/**
 * Conversation tuning (the contract: kattio-va docs/contracts/tuning.md). One file in Home Assistant holds every
 * timing, threshold and cutoff that shapes a conversation; the Kattio integration pushes it here with
 * `POST /v1/tuning` (`{"version": 1, "hash": "<8 hex>", "tuning": {<nested sections>}}`), and `GET /v1/tuning`
 * returns the payload in effect. The bridge takes the keys it owns, ignores the rest, keeps the last payload on
 * disk and applies it at once.
 *
 * A key the payload does not set means the bridge's own default: the installation's setting (va-bridge.json or a
 * PI_BRIDGE_* variable) where there is one, else the contract's value. So the bridge works the same without the
 * file.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { BridgeConfig } from "./config.ts";

export type TuningValue = number | boolean;

/** The keys the bridge owns, with the contract's defaults (today's values; new keys: the proposed value) */
export const BRIDGE_TUNING = {
  "interrupt.note_max_age_s": 60,
  "interrupt.stop_meaning_p": 0.5,
  "conversation.end_p": 0.8,
  "conversation.meant_p": 0.3,
  "conversation.meant_unknown_retry_p": 0.8,
  "conversation.active_s": 60,
  "conversation.notice_expects_answer_p": 0.5,
  "voice.ask_again_d": 30,
  "answer.budget_s": 15,
  "answer.slow_factor": 3,
  "answer.mid_sentence_s": 1.5,
  "answer.task_timeout_min": 10,
  "answer.abort_settle_ms": 150,
  "answer.abandoned_wait_s": 5,
  "answer.empty_retries": 1,
  "answer.speech_cps": 14,
  "answer.early": false,
  "answer.early_keep_s": 20,
  "memory.summary_after_min": 1,
  "memory.recent_talk_min": 120,
  "memory.session_idle_min": 120,
  "memory.note_keep_d": 3,
  "memory.conversations_keep_d": 30,
  "jobs.report_wait_s": 600,
  "jobs.lost_report_max_age_h": 2,
  "jobs.wakeup_max_late_min": 30,
  "turn.continue_window_s": 2.0,
  "trace.text": true,
  "trace.keep_d": 14,
} as const satisfies Record<string, TuningValue>;

export type TuningKey = keyof typeof BRIDGE_TUNING;

export interface TuningPayload {
  version: number;
  hash: string;
  tuning: Record<string, unknown>;
}

/** The installation's own settings that stand in for a key the payload leaves out (va-bridge.json / PI_BRIDGE_*) */
export function configDefaults(cfg: Partial<BridgeConfig>): Partial<Record<TuningKey, TuningValue>> {
  const out: Partial<Record<TuningKey, TuningValue>> = {};
  const set = (k: TuningKey, v: TuningValue | undefined) => {
    if (v !== undefined && (typeof v === "boolean" || Number.isFinite(v))) out[k] = v;
  };
  set("conversation.meant_p", cfg.screenThreshold);
  set("conversation.meant_unknown_retry_p", cfg.screenUnknownThreshold);
  set("voice.ask_again_d", cfg.voiceAskAgainDays);
  set("answer.budget_s", cfg.defaultBudgetS);
  set("answer.task_timeout_min", cfg.taskTimeoutMinutes);
  set("answer.early", cfg.earlyAnswers);
  set("memory.summary_after_min", cfg.summaryAfterMinutes);
  set("memory.session_idle_min", cfg.idleMinutes);
  set("memory.note_keep_d", cfg.memoryKeepDays);
  set("memory.conversations_keep_d", cfg.conversationKeepDays);
  return out;
}

/** A value from the nested sections: "turn.end.complete_p" is tuning.turn.end.complete_p (a flat "a.b" key works too) */
export function lookup(tuning: Record<string, unknown> | undefined, key: string): unknown {
  if (!tuning) return undefined;
  if (key in tuning) return tuning[key];
  let at: unknown = tuning;
  for (const part of key.split(".")) {
    if (!at || typeof at !== "object" || Array.isArray(at)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/** A short hash of the tuning, for a payload that comes without one */
export function tuningHash(tuning: Record<string, unknown>): string {
  return createHash("sha1").update(JSON.stringify(tuning)).digest("hex").slice(0, 8);
}

/** The payload as sent, checked; an error says what is wrong */
export function parsePayload(body: unknown): TuningPayload {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("the body must be a JSON object");
  const b = body as Record<string, unknown>;
  const tuning = b.tuning ?? {};
  if (!tuning || typeof tuning !== "object" || Array.isArray(tuning)) throw new Error("tuning must be an object of sections");
  const version = b.version === undefined ? 1 : Number(b.version);
  if (!Number.isInteger(version) || version < 1) throw new Error("version must be a positive integer");
  const hash = typeof b.hash === "string" && b.hash.trim() ? b.hash.trim() : tuningHash(tuning as Record<string, unknown>);
  return { version, hash, tuning: tuning as Record<string, unknown> };
}

export class Tuning {
  private payload?: TuningPayload;
  private readonly file?: string;
  private fallback: Partial<Record<TuningKey, TuningValue>>;

  constructor(file?: string, fallback: Partial<Record<TuningKey, TuningValue>> = {}) {
    this.file = file;
    this.fallback = fallback;
    if (file) {
      try {
        this.payload = parsePayload(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch {
        // nothing pushed yet
      }
    }
  }

  /** The hash of the tuning in effect ("" when none was pushed): every trace event names it */
  get hash(): string {
    return this.payload?.hash ?? "";
  }

  /** The payload in effect (GET /v1/tuning) */
  get current(): TuningPayload {
    return this.payload ?? { version: 1, hash: "", tuning: {} };
  }

  /** A new payload: kept on disk, in effect at once */
  apply(body: unknown): TuningPayload {
    const p = parsePayload(body);
    this.payload = p;
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(p));
      fs.renameSync(tmp, this.file);
    }
    return p;
  }

  /** A number key: the payload's value when it is a usable number, else the installation's, else the contract's */
  num(key: TuningKey): number {
    const v = lookup(this.payload?.tuning, key);
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
    const f = this.fallback[key];
    if (typeof f === "number") return f;
    return Number(BRIDGE_TUNING[key]);
  }

  /** A true/false key, the same way */
  flag(key: TuningKey): boolean {
    const v = lookup(this.payload?.tuning, key);
    if (typeof v === "boolean") return v;
    if (v === "true" || v === 1) return true;
    if (v === "false" || v === 0) return false;
    const f = this.fallback[key];
    if (typeof f === "boolean") return f;
    return Boolean(BRIDGE_TUNING[key]);
  }

  /** Every bridge key with the value in effect (health, the trace) */
  effective(): Record<string, TuningValue> {
    const out: Record<string, TuningValue> = {};
    for (const [k, def] of Object.entries(BRIDGE_TUNING)) {
      out[k] = typeof def === "boolean" ? this.flag(k as TuningKey) : this.num(k as TuningKey);
    }
    return out;
  }
}
