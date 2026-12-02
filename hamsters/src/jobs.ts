/** The jobs, kept in a JSON file: running and recent ones; one still running when the process stopped is "lost" */
import fs from "node:fs";
import path from "node:path";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "lost";
export const FINISHED: JobStatus[] = ["done", "failed", "cancelled", "lost"];

export interface Origin {
  /** the pi session that sent it */
  sessionId?: string;
  sessionFile?: string;
  /** its working directory (the hamster works there too) */
  cwd?: string;
}

export interface Job {
  id: string;
  type: string;
  task: string;
  status: JobStatus;
  created: number;
  started?: number;
  finished?: number;
  /** its final answer, in the form its type asks for */
  result?: string;
  error?: string;
  model?: string;
  turns?: number;
  /** files it made, relative to the sender's working directory */
  files?: string[];
  /** its folder (its working directory), while it runs and after if it made files */
  folder?: string;
  /** notes the sender added while it waited or worked */
  notes?: string[];
  /** the hamster's own session (its whole work) */
  sessionFile?: string;
  origin: Origin;
  /** its end was delivered: a listener said so (true), or the sending session got it. Never twice */
  reported?: boolean;
  /** how often its end was handed to the listeners without being delivered */
  attempts?: number;
  /** why its end will never be reported (too old after a restart) */
  dropped?: string;
}

/** Finished jobs kept */
const KEEP = 100;

export class JobStore {
  readonly file: string;
  private jobs: Job[] = [];

  constructor(file: string) {
    this.file = file;
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(saved)) this.jobs = saved;
    } catch {
      // nothing yet
    }
    // the process stopped while these ran (or waited): they are gone
    let lost = false;
    for (const j of this.jobs) {
      if (j.status === "running" || j.status === "queued") {
        j.status = "lost";
        j.finished = Date.now();
        j.error = "stopped when pi stopped";
        j.reported = false;
        lost = true;
      }
    }
    if (lost) this.save();
  }

  all(): Job[] {
    return this.jobs;
  }

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  add(job: Job): void {
    this.jobs.push(job);
    this.save();
  }

  save(): void {
    const running = this.jobs.filter((j) => !FINISHED.includes(j.status));
    const finished = this.jobs.filter((j) => FINISHED.includes(j.status)).slice(-KEEP);
    this.jobs = [...finished, ...running].sort((a, b) => a.created - b.created);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.jobs, null, 1));
    fs.renameSync(tmp, this.file);
  }
}
