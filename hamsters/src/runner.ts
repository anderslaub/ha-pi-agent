/**
 * The runner: one per process. Jobs wait for a free place (per type, and in all), run as their own sessions with
 * their type's model, tools and prompt, and end done, failed, cancelled or lost. When a job ends, the listeners
 * registered through the API hear of it (the bridge: it wakes the assistant); without listeners, the session that
 * sent it gets the result (a terminal pi).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renderReport, typeIndex } from "./types.ts";
import type { HamsterType, TypesResult } from "./types.ts";
import { FINISHED, JobStore } from "./jobs.ts";
import type { Job, Origin } from "./jobs.ts";
import { CLIP, clip, Tally } from "./trace.ts";
import type { EventListener, HamsterEvent, Step } from "./trace.ts";

export interface RunSpec {
  job: Job;
  type: HamsterType;
  model: string;
  signal: AbortSignal;
  /** the runner hands notes from the sender to the running hamster through this */
  onSteer?: (fn: (note: string) => void | Promise<void>) => void;
  /** what happens in the job, for its trace (trace.ts) */
  trace?: (step: Step) => void;
}

export interface RunResult {
  text: string;
  turns: number;
  sessionFile?: string;
  /** files it made (relative to the sender's working directory) */
  files?: string[];
  /** stopped at the type's turn limit (the text is what it had then) */
  cutOff?: boolean;
}

/** Runs one job with one model; throws when it couldn't (the next model is tried if nothing was done yet) */
export type Execute = (spec: RunSpec) => Promise<RunResult>;

/**
 * Hears of a job that ended. It answers whether the job's end was delivered (spoken, or handed to the conversation
 * that sent it): `true` marks the job reported; `false` (or a throw) leaves it for a later try and the next
 * listener. A listener that answers nothing (one written before answers were asked for) counts as delivered.
 */
export type FinishedListener = (job: Job) => boolean | void | Promise<boolean | void>;

/** A job's start and end for a conversation trace (the `agent.job` event of the trace contract) */
export interface JobRecord {
  job: string;
  type: string;
  model: string;
  /** from sent to started (or to now / its end, when it never started) */
  queued_ms: number;
  /** from started to finished (or to now, while it runs) */
  run_ms?: number;
  status: Job["status"];
  reported: boolean;
}

/** The settings the runner takes from the conversation tuning (its `jobs` section) */
export interface RunnerTuning {
  /** jobs running at once, all types together (`jobs.max_running`) */
  maxRunning: number;
  /** a job that ended unreported (lost at a restart) longer ago than this is not reported (`jobs.lost_report_max_age_h`) */
  lostReportMaxAgeH: number;
}

/** What other extensions (the bridge) use: globalThis[Symbol.for("pi-hamsters")] */
export interface HamstersApi {
  onFinished(fn: FinishedListener): () => void;
  /** the trace of every job: started, its steps, done (trace.ts) */
  onEvent(fn: EventListener): () => void;
  send(type: string, task: string, origin?: Origin): Job;
  get(id: string): Job | undefined;
  list(): Job[];
  cancel(id: string): Job | undefined;
  steer(id: string, note: string): Promise<Job | undefined>;
  /** the message for the assistant about a job (its type's report when done) */
  describe(job: Job): string;
  types(): TypesResult;
  /** the type index for the assistant's prompt: one short line per type */
  index(): string;
  /** a job's start/end fields for a trace (`agent.job`) */
  record(id: string): JobRecord | undefined;
  /**
   * The conversation tuning (its nested sections as sent, `{jobs: {max_running, lost_report_max_age_h}}`, or
   * dotted keys): applied at once and kept for the next start. Keys it doesn't own are ignored; a missing key
   * means the default. Returns the settings in effect.
   */
  tune(tuning: Record<string, unknown>): RunnerTuning;
  /** a job of this type with (nearly) the same task that is on its way: queued, running, or done but not yet told */
  similar(type: string, task: string): Job | undefined;
}

export const API_KEY = Symbol.for("pi-hamsters");
/** all types together at most this many at once (default of `jobs.max_running`) */
export const MAX_RUNNING = 4;
/** default of `jobs.lost_report_max_age_h` */
export const LOST_REPORT_MAX_AGE_H = 2;
/** a job whose end wasn't delivered is tried again after these delays (and with every new listener) */
export const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000];

/** Tuning keys as the runner reads them: the nested section, or a dotted key */
function tuningValue(t: Record<string, unknown>, section: string, key: string): unknown {
  const sec = t[section];
  if (sec && typeof sec === "object" && key in (sec as object)) return (sec as Record<string, unknown>)[key];
  return t[`${section}.${key}`];
}

function positiveNumber(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The words of a task that carry its meaning */
function words(task: string): Set<string> {
  return new Set(task.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
}

/** Whether two tasks ask for the same: the same words, mostly (Jaccard ≥ 0.6) */
export function sameTask(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

export class Runner implements HamstersApi {
  private listeners = new Set<FinishedListener>();
  private running = new Map<string, AbortController>();
  private steerers = new Map<string, (note: string) => void | Promise<void>>();
  private eventListeners = new Set<EventListener>();
  private tallies = new Map<string, Tally>();
  /** jobs whose end is being handed over now (never twice at once) */
  private delivering = new Set<string>();
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** a job ended with no listener: handed to whoever sent it (set by the extension) */
  fallback?: (job: Job) => boolean;
  /** a done job's result, changed before it is reported (set by the extension: "seen before" marks) */
  finishResult?: (type: HamsterType, result: string) => string;

  readonly store: JobStore;
  private readonly loadTypes: () => TypesResult;
  private readonly execute: Execute;
  private settings: RunnerTuning;
  /** the settings a missing tuning key falls back to */
  private readonly defaults: RunnerTuning;
  /** where the last tuning is kept (none: not kept) */
  private readonly tuningFile?: string;
  /** delays before trying an undelivered end again (tests make them short) */
  retryMs: number[] = RETRY_MS;

  /**
   * `options`: a number is the old `maxRunning`; `tuningFile` keeps the last tuning across restarts (it is read
   * here, so lost jobs are judged by it before anyone tunes the runner).
   */
  constructor(
    store: JobStore,
    loadTypes: () => TypesResult,
    execute: Execute,
    options: number | { maxRunning?: number; lostReportMaxAgeH?: number; tuningFile?: string } = {},
  ) {
    this.store = store;
    this.loadTypes = loadTypes;
    this.execute = execute;
    const o = typeof options === "number" ? { maxRunning: options } : options;
    this.defaults = { maxRunning: o.maxRunning ?? MAX_RUNNING, lostReportMaxAgeH: o.lostReportMaxAgeH ?? LOST_REPORT_MAX_AGE_H };
    this.settings = { ...this.defaults };
    this.tuningFile = o.tuningFile;
    if (this.tuningFile) {
      try {
        this.apply(JSON.parse(fs.readFileSync(this.tuningFile, "utf8")));
      } catch {
        // none yet
      }
    }
  }

  types(): TypesResult {
    return this.loadTypes();
  }

  index(): string {
    return typeIndex(this.loadTypes().types.values());
  }

  /** The settings in effect */
  get tuning(): RunnerTuning {
    return { ...this.settings };
  }

  private apply(t: Record<string, unknown>): void {
    this.settings = {
      maxRunning: Math.round(positiveNumber(tuningValue(t, "jobs", "max_running")) ?? this.defaults.maxRunning),
      lostReportMaxAgeH: positiveNumber(tuningValue(t, "jobs", "lost_report_max_age_h")) ?? this.defaults.lostReportMaxAgeH,
    };
  }

  tune(tuning: Record<string, unknown>): RunnerTuning {
    const t = tuning && typeof tuning === "object" ? tuning : {};
    this.apply(t);
    if (this.tuningFile) {
      try {
        const jobs = { max_running: this.settings.maxRunning, lost_report_max_age_h: this.settings.lostReportMaxAgeH };
        fs.mkdirSync(path.dirname(this.tuningFile), { recursive: true });
        fs.writeFileSync(this.tuningFile, JSON.stringify({ jobs }, null, 1));
      } catch (err) {
        console.error(`[hamsters] could not keep the tuning in ${this.tuningFile}`, err);
      }
    }
    // more places: waiting jobs may start now
    this.pump();
    return this.tuning;
  }

  record(id: string): JobRecord | undefined {
    const job = this.store.get(id);
    return job ? jobRecord(job, this.loadTypes().types.get(job.type)) : undefined;
  }

  similar(typeName: string, task: string): Job | undefined {
    const name = typeName.trim().toLowerCase();
    return this.store
      .all()
      .filter((j) => j.type === name && !j.dropped)
      .filter((j) => j.status === "queued" || j.status === "running" || (j.status === "done" && !j.reported))
      .find((j) => sameTask(j.task, task));
  }

  onFinished(fn: FinishedListener): () => void {
    this.listeners.add(fn);
    // jobs that ended while nobody listened, or whose end wasn't delivered (lost when pi stopped, among others)
    for (const j of this.store.all()) if (FINISHED.includes(j.status) && !j.reported && !j.dropped) void this.report(j);
    return () => this.listeners.delete(fn);
  }

  onEvent(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private emit(ev: HamsterEvent): void {
    for (const fn of this.eventListeners) {
      try {
        fn(ev);
      } catch (err) {
        console.error(`[hamsters] an event listener failed for job ${ev.job_id}`, err);
      }
    }
  }

  private tally(job: Job): Tally {
    let t = this.tallies.get(job.id);
    if (!t) this.tallies.set(job.id, (t = new Tally()));
    return t;
  }

  /** One step of a job's trace */
  step(job: Job, s: Step): void {
    const t = this.tally(job);
    t.add(s);
    const now = Date.now();
    this.emit({ phase: "step", job_id: job.id, type: job.type, n: t.steps, t_ms: now - (job.started ?? job.created), at: now, ...s });
  }

  send(typeName: string, task: string, origin: Origin = {}): Job {
    const { types } = this.loadTypes();
    const type = types.get(typeName.trim().toLowerCase());
    if (!type) {
      const known = [...types.keys()];
      throw new Error(`No hamster type "${typeName}". ${known.length ? `Types: ${known.join(", ")}.` : "There are none."}`);
    }
    if (!task.trim()) throw new Error("The task is empty.");
    const job: Job = { id: randomUUID().slice(0, 8), type: type.name, task: task.trim(), status: "queued", created: Date.now(), origin };
    this.store.add(job);
    this.pump();
    return job;
  }

  get(id: string): Job | undefined {
    return this.store.get(id);
  }

  list(): Job[] {
    return [...this.store.all()];
  }

  cancel(id: string): Job | undefined {
    const job = this.store.get(id);
    if (!job || FINISHED.includes(job.status)) return job;
    this.step(job, { kind: "squash" });
    if (job.status === "queued") {
      this.finish(job, "cancelled", { error: "cancelled before it started" });
    } else {
      job.error = "cancelled";
      this.running.get(id)?.abort(new Error("cancelled"));
    }
    return job;
  }

  /** A note for a job: a waiting one gets it with its task, a running one as soon as it can take it */
  async steer(id: string, note: string): Promise<Job | undefined> {
    const job = this.store.get(id);
    const text = note.trim();
    if (!job || !text || FINISHED.includes(job.status)) return job;
    (job.notes ??= []).push(text);
    this.store.save();
    this.step(job, { kind: "note", text: clip(text, CLIP.text) });
    if (job.status === "running") await this.steerers.get(id)?.(text);
    return job;
  }

  describe(job: Job): string {
    return describeJob(job, this.loadTypes().types.get(job.type));
  }

  /** Start what may start now */
  private pump(): void {
    const { types } = this.loadTypes();
    for (const job of this.store.all()) {
      if (job.status !== "queued") continue;
      if (this.running.size >= this.settings.maxRunning) return;
      const type = types.get(job.type);
      if (!type) {
        this.finish(job, "failed", { error: `the hamster type "${job.type}" is gone` });
        continue;
      }
      const sameType = this.store.all().filter((j) => j.status === "running" && j.type === job.type).length;
      if (sameType >= type.concurrency) continue;
      void this.run(job, type);
    }
  }

  private async run(job: Job, type: HamsterType): Promise<void> {
    const ctl = new AbortController();
    this.running.set(job.id, ctl);
    job.status = "running";
    job.started = Date.now();
    this.store.save();
    this.emit({
      phase: "started",
      job_id: job.id,
      type: job.type,
      task: clip(job.task, CLIP.task)!,
      model: type.models[0] ?? "",
      models: type.models,
      tools: type.tools,
      waited_ms: job.started - job.created,
      queued_ms: job.started - job.created,
      origin_session_id: job.origin.sessionId,
      at: job.started,
      record: jobRecord(job, type),
    });
    const timer = setTimeout(
      () => ctl.abort(new Error(`took longer than ${type.timeoutMinutes} minutes`)),
      type.timeoutMinutes * 60_000,
    );
    timer.unref?.();
    const failures: string[] = [];
    try {
      for (const model of type.models) {
        if (ctl.signal.aborted) break;
        job.model = model;
        try {
          const r = await this.execute({
            job,
            type,
            model,
            signal: ctl.signal,
            onSteer: (fn) => this.steerers.set(job.id, fn),
            trace: (s) => this.step(job, s),
          });
          job.turns = r.turns;
          job.sessionFile = r.sessionFile ?? job.sessionFile;
          if (r.files?.length) job.files = r.files;
          if (ctl.signal.aborted) break;
          let text = r.text.trim();
          if (!text) throw new Error("it ended without a result");
          if (this.finishResult) {
            try {
              text = this.finishResult(type, text);
            } catch (err) {
              console.error(`[hamsters] could not finish the result of job ${job.id}`, err);
            }
          }
          this.finish(job, "done", {
            result: r.cutOff ? `${text}\n(Stopped at its limit of ${type.maxTurns} turns: this may be incomplete.)` : text,
          });
          return;
        } catch (err) {
          if (ctl.signal.aborted) break;
          failures.push(`${model}: ${(err as Error).message}`);
          this.step(job, { kind: "model_failed", model, error: clip((err as Error).message, CLIP.text) });
          // something was done already (the error says how many turns): not again with another model
          const turns = (err as { turns?: number }).turns ?? 0;
          if (turns > 0) {
            job.turns = turns;
            break;
          }
        }
      }
      if (ctl.signal.aborted) {
        const reason = ctl.signal.reason instanceof Error ? ctl.signal.reason.message : "stopped";
        this.finish(job, reason === "cancelled" ? "cancelled" : "failed", { error: reason });
      } else {
        this.finish(job, "failed", { error: failures.join("; ") || "no model could run it" });
      }
    } finally {
      clearTimeout(timer);
      this.running.delete(job.id);
      this.steerers.delete(job.id);
      this.pump();
    }
  }

  private finish(job: Job, status: Job["status"], fields: Partial<Job>): void {
    Object.assign(job, fields, { status, finished: Date.now(), reported: false });
    if (!job.started) job.model ??= this.loadTypes().types.get(job.type)?.models[0];
    this.store.save();
    const t = this.tally(job);
    this.tallies.delete(job.id);
    this.emit({
      phase: "done",
      job_id: job.id,
      type: job.type,
      status,
      model: job.model,
      total_ms: job.finished! - job.created,
      ...(job.started ? { run_ms: job.finished! - job.started } : {}),
      queued_ms: (job.started ?? job.finished!) - job.created,
      turns: job.turns,
      steps: t.steps,
      tokens_in: t.tokens_in,
      tokens_out: t.tokens_out,
      cost: t.cost,
      result: clip(job.result, CLIP.text),
      error: job.error,
      files: job.files,
      session_file: job.sessionFile,
      origin_session_id: job.origin.sessionId,
      at: job.finished!,
      record: jobRecord(job),
    });
    void this.report(job);
  }

  /** Too old to be told: it ended unreported longer ago than `jobs.lost_report_max_age_h` (a lost one: since it started) */
  private tooOld(job: Job, now = Date.now()): boolean {
    const since = job.status === "lost" ? (job.started ?? job.created) : (job.finished ?? job.created);
    return now - since > this.settings.lostReportMaxAgeH * 3_600_000;
  }

  /**
   * Hands a job's end to the listeners (or, with none, to the session that sent it). It is marked reported only
   * when one says it was delivered (I8); otherwise it is tried again later and with the next listener.
   */
  private async report(job: Job): Promise<void> {
    if (job.reported || job.dropped || this.delivering.has(job.id)) return;
    if (this.tooOld(job)) {
      job.dropped = `ended unreported more than ${this.settings.lostReportMaxAgeH} h ago`;
      this.store.save();
      return;
    }
    clearTimeout(this.retryTimers.get(job.id));
    this.retryTimers.delete(job.id);
    this.delivering.add(job.id);
    let delivered = false;
    try {
      if (this.listeners.size) {
        for (const fn of [...this.listeners]) {
          try {
            const ok = await fn(job);
            if (ok === true || ok === undefined) delivered = true;
          } catch (err) {
            console.error(`[hamsters] a listener failed for job ${job.id}`, err);
          }
        }
      } else if (this.fallback?.(job)) {
        delivered = true;
      }
    } finally {
      this.delivering.delete(job.id);
    }
    if (delivered) {
      job.reported = true;
      this.store.save();
      return;
    }
    if (!this.listeners.size) return; // the next listener (or the sender's next session) gets it
    job.attempts = (job.attempts ?? 0) + 1;
    this.store.save();
    const wait = this.retryMs[job.attempts - 1];
    if (wait === undefined) return; // given up until the next listener
    const timer = setTimeout(() => {
      this.retryTimers.delete(job.id);
      void this.report(job);
    }, wait);
    timer.unref?.();
    this.retryTimers.set(job.id, timer);
  }
}

/** A job's fields for a trace (`agent.job`): times so far while it waits or runs */
export function jobRecord(job: Job, type?: HamsterType, now = Date.now()): JobRecord {
  const end = job.finished ?? now;
  return {
    job: job.id,
    type: job.type,
    model: job.model ?? type?.models[0] ?? "",
    queued_ms: (job.started ?? end) - job.created,
    ...(job.started ? { run_ms: end - job.started } : {}),
    status: job.status,
    reported: !!job.reported,
  };
}

/** The process's runner (made by the first extension instance that loads) */
export function shared(make: () => Runner): Runner {
  const g = globalThis as Record<symbol, unknown>;
  return (g[API_KEY] ??= make()) as Runner;
}

/** The message for the assistant about a job: its type's report when done, else what happened and why */
export function describeJob(job: Job, type?: HamsterType): string {
  if (job.status === "done") {
    const files = (job.files ?? []).join(", ");
    let text = renderReport(type?.report ?? "", {
      name: job.type,
      id: job.id,
      status: job.status,
      task: job.task,
      result: job.result ?? "",
      error: "",
      files,
    });
    if (files && !text.includes(files)) text += `\nFiles: ${files}`;
    return text;
  }
  const head = `[Hamster ${job.type}, job ${job.id}: ${job.status}]\nTask: ${job.task}`;
  if (job.status === "queued" || job.status === "running") return head;
  return `${head}\nWhy: ${job.error ?? "unknown"}`;
}
