import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JobStore } from "../src/jobs.ts";
import type { Job } from "../src/jobs.ts";
import { jobRecord, Runner, sameTask } from "../src/runner.ts";
import type { Execute, RunSpec } from "../src/runner.ts";
import type { HamsterType } from "../src/types.ts";

const type = (over: Partial<HamsterType> = {}): HamsterType => ({
  name: "news",
  description: "d",
  index: "d",
  models: ["a/one", "b/two"],
  tools: [],
  imageModels: [],
  maxTurns: 5,
  timeoutMinutes: 1,
  concurrency: 1,
  result: "",
  report: "",
  seen: false,
  prompt: "p",
  file: "/x/news.md",
  ...over,
});

const store = () => new JobStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ham-")), "jobs.json"));
const types = (...t: HamsterType[]) => () => ({ types: new Map(t.map((x) => [x.name, x])), errors: [] });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A fake model: each call waits for release() unless told otherwise */
function fake(answer: (spec: RunSpec) => Promise<string> | string) {
  const calls: RunSpec[] = [];
  const execute: Execute = async (spec) => {
    calls.push(spec);
    return { text: await answer(spec), turns: 1 };
  };
  return { calls, execute };
}

async function finished(r: Runner): Promise<Job[]> {
  const done: Job[] = [];
  r.onFinished((j) => {
    done.push({ ...j });
  });
  return done;
}

test("a job runs and its result goes to the listeners, once", async () => {
  const f = fake(() => "Three headlines.");
  const r = new Runner(store(), types(type()), f.execute);
  const done = await finished(r);
  const job = r.send("News", "latest news", { sessionId: "s1" });
  assert.equal(job.status === "queued" || job.status === "running", true);
  await tick();
  assert.equal(done.length, 1);
  assert.equal(done[0].status, "done");
  assert.equal(done[0].result, "Three headlines.");
  assert.equal(done[0].origin.sessionId, "s1");
  assert.equal(f.calls[0].model, "a/one");
});

test("unknown types and empty tasks are refused", () => {
  const r = new Runner(store(), types(type()), fake(() => "x").execute);
  assert.throws(() => r.send("weather", "x"), /No hamster type "weather". Types: news/);
  assert.throws(() => r.send("news", "  "), /empty/);
});

test("one of a type at a time (concurrency 1): the second waits", async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const f = fake(async () => {
    await gate;
    return "ok";
  });
  const r = new Runner(store(), types(type()), f.execute);
  const done = await finished(r);
  r.send("news", "one");
  const second = r.send("news", "two");
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(r.get(second.id)?.status, "queued");
  release();
  await tick(20);
  assert.equal(f.calls.length, 2);
  assert.equal(done.length, 2);
});

test("the next model is tried when one fails before doing anything, not after", async () => {
  const r1 = new Runner(store(), types(type()), async (spec) => {
    if (spec.model === "a/one") throw new Error("no key");
    return { text: "from two", turns: 2 };
  });
  const d1 = await finished(r1);
  r1.send("news", "x");
  await tick();
  assert.equal(d1[0].status, "done");
  assert.equal(d1[0].model, "b/two");

  const tried: string[] = [];
  const r2 = new Runner(store(), types(type()), async (spec) => {
    tried.push(spec.model);
    throw Object.assign(new Error("broke halfway"), { turns: 3 });
  });
  const d2 = await finished(r2);
  r2.send("news", "x");
  await tick();
  assert.deepEqual(tried, ["a/one"]);
  assert.equal(d2[0].status, "failed");
  assert.match(d2[0].error ?? "", /broke halfway/);
});

test("a job that takes too long is stopped", async () => {
  const r = new Runner(store(), types(type({ timeoutMinutes: 0.0005 })), async (spec) => {
    await new Promise((res) => spec.signal.addEventListener("abort", res));
    return { text: "late", turns: 1 };
  });
  const done = await finished(r);
  r.send("news", "x");
  await tick(80);
  assert.equal(done[0].status, "failed");
  assert.match(done[0].error ?? "", /longer than/);
});

test("cancelling: a running job is stopped, a waiting one never starts", async () => {
  const r = new Runner(store(), types(type()), async (spec) => {
    await new Promise((res) => spec.signal.addEventListener("abort", res));
    return { text: "", turns: 0 };
  });
  const done = await finished(r);
  const a = r.send("news", "a");
  const b = r.send("news", "b");
  await tick();
  r.cancel(b.id);
  r.cancel(a.id);
  await tick();
  assert.deepEqual(done.map((j) => j.status).sort(), ["cancelled", "cancelled"]);
});

test("jobs running when pi stopped are lost, and reported to the first listener", async () => {
  const s = store();
  s.add({ id: "j1", type: "news", task: "x", status: "running", created: Date.now() - 60_000, origin: {} });
  const again = new JobStore(s.file);
  assert.equal(again.get("j1")?.status, "lost");
  const r = new Runner(again, types(type()), fake(() => "x").execute);
  const done = await finished(r);
  await tick();
  assert.equal(done[0].id, "j1");
  assert.equal(done[0].status, "lost");
  // not again for a second listener
  const more = await finished(r);
  await tick();
  assert.equal(more.length, 0);
});

test("without listeners the sending session gets it (the fallback)", async () => {
  const r = new Runner(store(), types(type()), fake(() => "Result.").execute);
  const got: Job[] = [];
  r.fallback = (j) => {
    got.push(j);
    return true;
  };
  r.send("news", "x", { sessionId: "s1" });
  await tick();
  assert.equal(got[0].result, "Result.");
  assert.equal(got[0].reported, true);
});

test("a result cut off at the turn limit says so", async () => {
  const r = new Runner(store(), types(type()), async () => ({ text: "Partial.", turns: 5, cutOff: true }));
  const done = await finished(r);
  r.send("news", "x");
  await tick();
  assert.match(done[0].result ?? "", /^Partial\.\n\(Stopped at its limit of 5 turns/);
});

test("steering: a waiting job gets the note with its task, a running one right away, a finished one not", async () => {
  const notes: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const execute: Execute = async (spec) => {
    spec.onSteer?.((n) => {
      notes.push(n);
    });
    await gate;
    return { text: "ok", turns: 1 };
  };
  const r = new Runner(store(), types(type()), execute);
  r.onFinished(() => undefined);
  const a = r.send("news", "first");
  const b = r.send("news", "second"); // waits: concurrency 1
  await tick();
  await r.steer(b.id, "also sport");
  assert.deepEqual(b.notes, ["also sport"]);
  await r.steer(a.id, "only Denmark");
  assert.deepEqual(notes, ["only Denmark"]);
  release();
  await tick(20);
  assert.equal(a.status, "done");
  assert.equal((await r.steer(a.id, "too late"))?.notes?.length, 1);
});

test("describe: a done job through its type's report (files added when it doesn't name them), else why", async () => {
  const t = type({ report: "[{name} back]\n{result}" });
  const r = new Runner(store(), types(t), async () => ({ text: "Rain tomorrow.", turns: 1, files: ["hamster-work/j/a.png"] }));
  r.onFinished(() => undefined);
  const job = r.send("news", "weather");
  await tick();
  assert.equal(r.describe(job), "[news back]\nRain tomorrow.\nFiles: hamster-work/j/a.png");
  const failed = { ...job, status: "failed" as const, error: "no key" };
  assert.match(r.describe(failed), /failed\]\nTask: weather\nWhy: no key$/);
});

test("the trace: started, steps (with tokens), a model that failed, done; all with the job id", async () => {
  const execute: Execute = async (spec) => {
    if (spec.model === "a/one") throw new Error("no key");
    spec.trace?.({ kind: "task", text: spec.job.task });
    spec.trace?.({ kind: "assistant", tool_calls: [{ name: "web", args: "{}" }], tokens_in: 100, tokens_out: 20, cost: 0.01, ms: 300 });
    spec.trace?.({ kind: "tool", name: "web", args: "{}", result: "page", failed: false, ms: 50 });
    spec.trace?.({ kind: "assistant", text: "Done.", tokens_in: 150, tokens_out: 5, cost: 0.02, ms: 200 });
    return { text: "Done.", turns: 2, sessionFile: "/s.jsonl" };
  };
  const r = new Runner(store(), types(type()), execute);
  const events: any[] = [];
  r.onEvent((e) => events.push(e));
  const job = r.send("news", "latest", { sessionId: "s1" });
  await tick();
  assert.deepEqual(events.map((e) => (e.phase === "step" ? e.kind : e.phase)), ["started", "model_failed", "task", "assistant", "tool", "assistant", "done"]);
  assert.ok(events.every((e) => e.job_id === job.id && e.type === "news"));
  assert.equal(events[0].model, "a/one");
  assert.deepEqual(events[0].models, ["a/one", "b/two"]);
  assert.equal(events[0].origin_session_id, "s1");
  assert.match(events[1].error, /no key/);
  assert.deepEqual(events.slice(1, -1).map((e) => e.n), [1, 2, 3, 4, 5]);
  const done = events.at(-1);
  assert.equal(done.status, "done");
  assert.equal(done.model, "b/two");
  assert.equal(done.tokens_in, 250);
  assert.equal(done.tokens_out, 25);
  assert.ok(Math.abs(done.cost - 0.03) < 1e-9);
  assert.equal(done.steps, 5);
  assert.equal(done.result, "Done.");
  assert.equal(done.session_file, "/s.jsonl");
  assert.equal(typeof done.total_ms, "number");
});

test("the trace of a note and a squash", async () => {
  let release!: () => void;
  const execute: Execute = (spec) =>
    new Promise((resolve, reject) => {
      release = () => resolve({ text: "x", turns: 1 });
      spec.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const r = new Runner(store(), types(type()), execute);
  const events: any[] = [];
  r.onEvent((e) => events.push(e));
  const job = r.send("news", "latest");
  await tick();
  await r.steer(job.id, "only Danish news");
  r.cancel(job.id);
  await tick();
  assert.deepEqual(events.map((e) => (e.phase === "step" ? e.kind : e.phase)), ["started", "note", "squash", "done"]);
  assert.equal(events[1].text, "only Danish news");
  assert.equal(events.at(-1).status, "cancelled");
  void release;
});

// ------------------------------------------------------------------------------ I8: reported only when delivered

test("I8: a job is marked reported only when a listener says it was delivered; false leaves it for a retry", async () => {
  const r = new Runner(store(), types(type()), fake(() => "Lights on.").execute);
  r.retryMs = [20];
  const answers = [false, true];
  const seen: string[] = [];
  r.onFinished(async (j) => {
    seen.push(j.id);
    return answers.shift() ?? true;
  });
  const job = r.send("news", "x");
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(r.get(job.id)?.reported, false);
  assert.equal(r.get(job.id)?.attempts, 1);
  await tick(60);
  assert.equal(seen.length, 2);
  assert.equal(r.get(job.id)?.reported, true);
  assert.equal(r.record(job.id)?.reported, true);
});

test("I8: a listener that throws counts as not delivered; the next listener gets the job, once", async () => {
  const s = store();
  const r = new Runner(s, types(type()), fake(() => "x").execute);
  r.retryMs = [];
  const off = r.onFinished(() => {
    throw new Error("session busy");
  });
  const job = r.send("news", "x");
  await tick();
  assert.equal(r.get(job.id)?.reported, false);
  off();
  const got: string[] = [];
  r.onFinished(async (j) => {
    got.push(j.id);
    return true;
  });
  await tick();
  assert.deepEqual(got, [job.id]);
  assert.equal(r.get(job.id)?.reported, true);
  // kept on disk
  assert.equal(new JobStore(s.file).get(job.id)?.reported, true);
});

test("I8: a listener that answers nothing (written before I8) still counts as delivered", async () => {
  const r = new Runner(store(), types(type()), fake(() => "x").execute);
  r.onFinished(() => undefined);
  const job = r.send("news", "x");
  await tick();
  assert.equal(r.get(job.id)?.reported, true);
});

test("I8: a job is never handed over twice at once (a new listener while it is being delivered)", async () => {
  const r = new Runner(store(), types(type()), fake(() => "x").execute);
  let release!: (v: boolean) => void;
  let calls = 0;
  r.onFinished(() => {
    calls++;
    return new Promise<boolean>((res) => (release = res));
  });
  r.send("news", "x");
  await tick();
  r.onFinished(() => {
    calls++;
    return true;
  });
  await tick();
  assert.equal(calls, 1);
  release(true);
  await tick();
});

test("#17: jobs lost at a restart longer ago than jobs.lost_report_max_age_h are dropped, younger ones reported", async () => {
  const s = store();
  const now = Date.now();
  s.add({ id: "old", type: "news", task: "x", status: "running", created: now - 3 * 3_600_000, started: now - 3 * 3_600_000, origin: {} });
  s.add({ id: "young", type: "news", task: "y", status: "running", created: now - 60_000, started: now - 60_000, origin: {} });
  const again = new JobStore(s.file);
  const r = new Runner(again, types(type()), fake(() => "x").execute);
  const got: string[] = [];
  r.onFinished((j) => {
    got.push(j.id);
    return true;
  });
  await tick();
  assert.deepEqual(got, ["young"]);
  assert.match(r.get("old")?.dropped ?? "", /more than 2 h ago/);
  assert.equal(r.get("old")?.reported, false);

  // the tuning's age limit
  const s2 = store();
  s2.add({ id: "j", type: "news", task: "x", status: "running", created: now - 30 * 60_000, started: now - 30 * 60_000, origin: {} });
  const r2 = new Runner(new JobStore(s2.file), types(type()), fake(() => "x").execute);
  r2.tune({ jobs: { lost_report_max_age_h: 0.25 } });
  const got2: string[] = [];
  r2.onFinished((j) => {
    got2.push(j.id);
    return true;
  });
  await tick();
  assert.deepEqual(got2, []);
  assert.ok(r2.get("j")?.dropped);
});

// ------------------------------------------------------------------------------ tuning

test("tuning: jobs.max_running from the tuning payload (nested or dotted), kept for the next start", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-tune-"));
  const tuningFile = path.join(dir, "tuning.json");
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const f = fake(async () => {
    await gate;
    return "ok";
  });
  const many = types(type({ concurrency: 10 }));
  const r = new Runner(store(), many, f.execute, { tuningFile });
  assert.deepEqual(r.tuning, { maxRunning: 4, lostReportMaxAgeH: 2 });
  r.tune({ jobs: { max_running: 1 }, turn: { end: { p: 0.5 } } });
  r.onFinished(() => true);
  r.send("news", "one");
  r.send("news", "two");
  await tick();
  assert.equal(f.calls.length, 1);
  // more room: the waiting one starts at once
  r.tune({ "jobs.max_running": 2 });
  await tick();
  assert.equal(f.calls.length, 2);
  release();
  await tick();
  // kept: a new runner starts with it; a missing key means the default
  assert.equal(new Runner(store(), many, f.execute, { tuningFile }).tuning.maxRunning, 2);
  assert.equal(r.tune({}).maxRunning, 4);
  assert.equal(r.tune({ jobs: { max_running: "x", lost_report_max_age_h: -1 } }).lostReportMaxAgeH, 2);
});

// ------------------------------------------------------------------------------ trace

test("trace: started and done carry the agent.job fields (job, type, model, queued_ms, run_ms, status, reported)", async () => {
  const r = new Runner(store(), types(type()), fake(() => "x").execute);
  const events: any[] = [];
  r.onEvent((e) => events.push(e));
  r.onFinished(() => true);
  const job = r.send("news", "x");
  await tick();
  const started = events.find((e) => e.phase === "started");
  const done = events.find((e) => e.phase === "done");
  assert.deepEqual(Object.keys(started.record).sort(), ["job", "model", "queued_ms", "reported", "run_ms", "status", "type"]);
  assert.equal(started.record.status, "running");
  assert.equal(started.queued_ms, started.record.queued_ms);
  assert.equal(done.record.job, job.id);
  assert.equal(done.record.model, "a/one");
  assert.equal(done.record.status, "done");
  assert.equal(done.record.reported, false);
  assert.equal(typeof done.queued_ms, "number");
  assert.equal(r.record(job.id)?.reported, true);
  assert.equal(r.record("nope"), undefined);
  // a job that never started: no run time, the type's first model
  const rec = jobRecord({ id: "q", type: "news", task: "x", status: "cancelled", created: 100, finished: 350, origin: {} }, type());
  assert.deepEqual(rec, { job: "q", type: "news", model: "a/one", queued_ms: 250, status: "cancelled", reported: false });
});

// ------------------------------------------------------------------------------ #14: not twice

test("#14: a job of the same type with nearly the same task on its way is found (queued, running, done but not told)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const r = new Runner(store(), types(type()), fake(async () => {
    await gate;
    return "ok";
  }).execute);
  let deliver = false;
  r.onFinished(() => deliver);
  r.retryMs = [];
  const job = r.send("news", "The latest news from Denmark");
  await tick();
  assert.equal(r.similar("News", "latest news from Denmark, please")?.id, job.id);
  assert.equal(r.similar("news", "Pictures of cats on the moon"), undefined);
  assert.equal(r.similar("nerd", "The latest news from Denmark"), undefined);
  release();
  await tick();
  // done, but its result not yet delivered: still on its way
  assert.equal(r.similar("news", "latest news Denmark")?.id, job.id);
  deliver = true;
  r.onFinished(() => true);
  await tick();
  assert.equal(r.similar("news", "latest news Denmark"), undefined);
  assert.equal(sameTask("turn on the living room lights", "Turn on the lights in the living room"), true);
  assert.equal(sameTask("turn on the living room lights", "turn off the kitchen lights"), false);
});

test("the type index of the runner", () => {
  const r = new Runner(store(), types(type({ name: "lights", index: "switch lights by room" }), type()), fake(() => "x").execute);
  assert.equal(r.index(), "- lights: switch lights by room\n- news: d");
});
