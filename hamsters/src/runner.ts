/**
 * The runner: one per process. Jobs wait for a free place (per type, and in all), run as their own sessions with
 * their type's model, tools and prompt, and end done, failed, cancelled or lost. When a job ends, the listeners
 * registered through the API hear of it (the bridge: it wakes the assistant); without listeners, the session that
 * sent it gets the result (a terminal pi).
 */
import { randomUUID } from "node:crypto";
import { renderReport } from "./types.ts";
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

export type FinishedListener = (job: Job) => void | Promise<void>;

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
}

export const API_KEY = Symbol.for("pi-hamsters");
/** all types together at most this many at once */
export const MAX_RUNNING = 4;

export class Runner implements HamstersApi {
  private listeners = new Set<FinishedListener>();
  private running = new Map<string, AbortController>();
  private steerers = new Map<string, (note: string) => void | Promise<void>>();
  private eventListeners = new Set<EventListener>();
  private tallies = new Map<string, Tally>();
  /** a job ended with no listener: handed to whoever sent it (set by the extension) */
  fallback?: (job: Job) => boolean;
  /** a done job's result, changed before it is reported (set by the extension: "seen before" marks) */
  finishResult?: (type: HamsterType, result: string) => string;

  readonly store: JobStore;
  private readonly loadTypes: () => TypesResult;
  private readonly execute: Execute;
  private readonly maxRunning: number;

  constructor(store: JobStore, loadTypes: () => TypesResult, execute: Execute, maxRunning = MAX_RUNNING) {
    this.store = store;
    this.loadTypes = loadTypes;
    this.execute = execute;
    this.maxRunning = maxRunning;
  }

  types(): TypesResult {
    return this.loadTypes();
  }

  onFinished(fn: FinishedListener): () => void {
    this.listeners.add(fn);
    // jobs that ended while nobody listened (lost when pi stopped, among others)
    for (const j of this.store.all()) if (FINISHED.includes(j.status) && j.reported === false) void this.report(j);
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
      if (this.running.size >= this.maxRunning) return;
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
      origin_session_id: job.origin.sessionId,
      at: job.started,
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
    });
    void this.report(job);
  }

  private async report(job: Job): Promise<void> {
    if (job.reported) return;
    if (this.listeners.size) {
      job.reported = true;
      this.store.save();
      for (const fn of this.listeners) {
        try {
          await fn(job);
        } catch (err) {
          console.error(`[hamsters] a listener failed for job ${job.id}`, err);
        }
      }
      return;
    }
    if (this.fallback?.(job)) {
      job.reported = true;
      this.store.save();
    }
  }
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
