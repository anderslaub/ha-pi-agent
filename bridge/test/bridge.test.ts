/**
 * The bridge end to end, with real pi sessions against a fake model: the session lane (#10–#12), a detached task and
 * its follow-up (#11), cut-off notes (#7), empty answers (#16), the notice device (#18), interruptions per session
 * (#31), continuation (I6), control verdicts (I7), notices' thread and expects_answer (I4), tuning (I1) and the
 * trace (I3), early answers adopted under the request's key (#30).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

type Line = Record<string, any>;

// ------------------------------------------------------------------------------------------ the fake model

function chunk(delta: unknown, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

/** Stream the pieces, each after its delay (ms) */
async function stream(res: http.ServerResponse, pieces: [number, string][]): Promise<void> {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: "" }));
  for (const [ms, text] of pieces) {
    if (ms) await new Promise((r) => setTimeout(r, ms));
    if (res.destroyed) return;
    res.write(chunk({ content: text }));
  }
  res.write(chunk({}, "stop"));
  res.end("data: [DONE]\n\n");
}

const textOf = (m: any) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));
/** every model request: its user messages */
const requests: string[][] = [];
const lastAsked = () => requests.at(-1)?.at(-1) ?? "";
const askedWith = (marker: string) => requests.filter((r) => r.at(-1)?.includes(marker)).map((r) => r.at(-1)!);
let emptyOnce = 0;

function reply(users: string[]): [number, string][] {
  const last = users.at(-1) ?? "";
  const any = (s: string) => users.some((u) => u.includes(s));
  if (last.includes("your answer was empty")) {
    if (any("EMPTYTWICE")) return [[0, ""]];
    return [[0, "Now I answer."]];
  }
  if (last.includes("EMPTYTWICE")) return [[0, ""]];
  if (last.includes("EMPTYONCE")) return [[0, emptyOnce++ ? "x" : ""]];
  if (last.includes("SLOWREPORT")) return [[2000, "Report delivered."]];
  if (last.includes("SLOWTASK")) return [[2500, "Task result: the lights are on."]];
  if (last.includes("LONGTALK")) return [[0, "Here is a long story about cats. "], [3000, "And then they all went home."]];
  if (last.includes("kitchen light")) return [[0, "Kitchen light on."]];
  if (last.includes("turn on the")) return [[1500, "Which one?"]];
  if (last.includes("Wake-up")) return [[0, "Time for the dentist! Ready?"]];
  if (last.includes("[Hamster")) return [[0, "The lights hamster says: done."]];
  return [[0, "OK."]];
}

let model: http.Server;
let bridge: any;
let server: http.Server;
let base: string;
const events: Line[] = [];
const classify: { answers?: (ctx: any) => any } = {};

before(async () => {
  model = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      const users = (body.messages ?? []).filter((m: any) => m.role === "user").map(textOf);
      requests.push(users);
      void stream(res, reply(users));
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const port = (model.address() as { port: number }).port;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-agent-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-ws-"));
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } } }),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { Bridge, createServer } = await import("../src/server.ts");
  const { loadConfig } = await import("../src/config.ts");
  const cfg = loadConfig(
    { PI_BRIDGE_TOKEN: "t".repeat(20), PI_BRIDGE_MODEL: "fake/m", PI_BRIDGE_CWD: cwd, PI_BRIDGE_WARMUP: "0", PI_BRIDGE_MEMORY: "0" },
    path.join(agentDir, "none.json"),
  );
  const quiet = { info() {}, error() {} };
  bridge = new Bridge(cfg, quiet as never);
  bridge.classifyHook = async (ctx: any) => classify.answers?.(ctx);
  const publish = bridge.events.publish.bind(bridge.events);
  bridge.events.publish = (ev: any, ...rest: any[]) => {
    events.push(ev);
    publish(ev, ...rest);
  };
  server = createServer(cfg, bridge, quiet as never);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server?.closeAllConnections();
  server?.close();
  await bridge?.close();
  model?.close();
});

const auth = { authorization: `Bearer ${"t".repeat(20)}`, "content-type": "application/json" };

/** A turn over HTTP: its NDJSON lines (abortAfterMs: the client goes away then, like Home Assistant dropping it) */
function turn(body: Record<string, unknown>, abortAfterMs?: number): Promise<Line[]> {
  return new Promise((resolve, reject) => {
    const lines: Line[] = [];
    const req = http.request(`${base}/v1/turn`, { method: "POST", headers: auth }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          if (buf.slice(0, nl).trim()) lines.push(JSON.parse(buf.slice(0, nl)));
          buf = buf.slice(nl + 1);
        }
      });
      res.on("end", () => resolve(lines));
      res.on("close", () => resolve(lines));
    });
    req.on("error", (e) => (abortAfterMs !== undefined ? resolve(lines) : reject(e)));
    req.end(JSON.stringify(body));
    if (abortAfterMs !== undefined) setTimeout(() => req.destroy(), abortAfterMs);
  });
}

const spoken = (lines: Line[]) => lines.filter((l) => l.t === "text").map((l) => l.d).join("").trim();
const done = (lines: Line[]): Line => lines.find((l) => l.t === "done") ?? {};

async function until<T>(fn: () => T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function call(method: string, p: string, body?: unknown): Promise<any> {
  const r = await fetch(`${base}${p}`, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json();
}

// ------------------------------------------------------------------------------------------ tests

test("tuning: POST and GET /v1/tuning; the bridge uses its keys at once (I1)", async () => {
  const r = await call("POST", "/v1/tuning", { version: 1, hash: "c0ffee01", tuning: { answer: { empty_retries: 1, speech_cps: 14 }, turn: { continue_window_s: 2 } } });
  assert.deepEqual(r, { ok: true, hash: "c0ffee01" });
  const g = await call("GET", "/v1/tuning");
  assert.equal(g.hash, "c0ffee01");
  assert.equal(g.tuning.answer.empty_retries, 1);
  assert.equal(bridge.tuning.num("answer.empty_retries"), 1);
  assert.equal((await call("POST", "/v1/tuning", { tuning: [] })).ok, false);
});

test("the session key is the request's thread; the trace has thread, conversation_id and satellite (#6, I3)", async () => {
  const lines = await turn({ text: "[Anders] hello", thread: "t-aaa", conversation_id: "01HA", satellite_id: "assist_satellite.box_1", box_session: "9f3a21c0", turn: 1 });
  assert.equal(spoken(lines), "OK.");
  assert.ok(bridge.entries.has("thread:t-aaa"));
  const tr = await call("GET", "/v1/trace?since=0");
  const ev = tr.events.findLast((e: any) => e.type === "agent.turn" && e.session === "thread:t-aaa");
  assert.ok(ev, "no agent.turn");
  assert.equal(ev.thread, "t-aaa");
  assert.equal(ev.conversation_id, "01HA");
  assert.equal(ev.satellite, "assist_satellite.box_1");
  assert.equal(ev.box_session, "9f3a21c0");
  assert.equal(ev.tuning, "c0ffee01");
  assert.equal(ev.outcome, "answered");
  assert.ok(ev.notes.includes("context"));
  assert.ok(typeof ev.seq === "number" && typeof ev.t === "number");
});

test("an empty answer is asked for again, then a short fallback is said (#16)", async () => {
  const once = await turn({ text: "EMPTYONCE please", session_key: "thread:t-empty1" });
  assert.equal(spoken(once), "Now I answer.");
  const twice = await turn({ text: "EMPTYTWICE please", session_key: "thread:t-empty2", empty_message: "Sorry, say that again?" });
  assert.equal(spoken(twice), "Sorry, say that again?");
  const ev = (await call("GET", "/v1/trace?since=0")).events.findLast((e: any) => e.session === "thread:t-empty2");
  assert.equal(ev.empty_retry, 1);
  assert.equal(ev.empty, true);
});

test("a user turn while the session answers its own turn waits for it, and gets its own answer (#10)", async () => {
  const key = "thread:t-own";
  await turn({ text: "hi", session_key: key });
  // a slow own turn in the same session (a hamster's report)
  const own = bridge.ownTurn(key, "SLOWREPORT now");
  await new Promise((r) => setTimeout(r, 200));
  const lines = await turn({ text: "[Anders] what time is it", session_key: key });
  const r = await own;
  assert.equal(r.speech, "Report delivered.");
  assert.equal(spoken(lines), "OK.", "the report's text never leaks into the user's answer");
  assert.ok(!lines.some((l) => l.t === "error"), JSON.stringify(lines));
});

test("a follow-up during a background task is answered as its own turn; the task keeps its result (#11)", async () => {
  const key = "thread:t-task";
  const first = await turn({ text: "SLOWTASK lights", session_key: key, budget_s: 0.25, satellite_id: "assist_satellite.box_1" });
  const detached = first.find((l) => l.t === "detached");
  assert.ok(detached, JSON.stringify(first));
  const follow = await turn({ text: "you already turned them on", session_key: key, satellite_id: "assist_satellite.box_2" });
  const d = done(follow);
  assert.equal(d.queued, true);
  assert.ok(d.task_id);
  const result = await until(() => events.find((e) => e.t === "task_done" && e.task_id === detached.task_id));
  assert.equal(result.text, "Task result: the lights are on.");
  const followed = await until(() => events.find((e) => e.t === "task_done" && e.task_id === d.task_id));
  assert.equal(followed.followup, true);
  assert.equal(followed.text, "OK.");
  // both go to the device of the latest request (#18)
  assert.equal(followed.satellite_id, "assist_satellite.box_2");
  assert.equal(typeof result.expects_answer, "boolean");
  assert.equal(result.thread, "t-task");
});

test("an answer cut off when the client goes away: the next prompt says so, and how much was heard (#7)", async () => {
  const key = "thread:t-cut";
  await turn({ text: "LONGTALK please", session_key: key }, 1200);
  await new Promise((r) => setTimeout(r, 400));
  await turn({ text: "[Anders] you stopped", session_key: key });
  const prompt = askedWith("you stopped").at(-1) ?? "";
  assert.match(prompt, /your previous answer was cut off \(it was dropped/);
  assert.match(prompt, /they heard about: \\?"Here is a long/);
  const ev = (await call("GET", "/v1/trace?since=0")).events.find((e: any) => e.session === key && e.aborted);
  assert.equal(ev.aborted.why, "aborted");
});

test("an interruption note goes to its own conversation only (#31)", async () => {
  await turn({ text: "hi", session_key: "thread:t-ia", satellite_id: "assist_satellite.kitchen" });
  await turn({ text: "hi", session_key: "thread:t-ib", satellite_id: "assist_satellite.office" });
  const r = await call("POST", "/v1/interruptions", { text: "wait", who: "Anders", heard_part: "The weather", satellite_id: "assist_satellite.kitchen" });
  assert.equal(r.session_key, "thread:t-ia");
  await turn({ text: "[Anders] other room", session_key: "thread:t-ib" });
  assert.doesNotMatch(askedWith("other room").at(-1) ?? "", /interrupted/);
  await turn({ text: "[Anders] the kitchen one", session_key: "thread:t-ia" });
  assert.match(askedWith("the kitchen one").at(-1) ?? "", /Anders interrupted your previous answer after you had said: \\?"The weather/);
});

test("a continuation stops the answer started and answers both parts as one request (I6)", async () => {
  const key = "thread:t-cont";
  const firstPart = turn({ text: "[Anders] turn on the", session_key: key });
  await new Promise((r) => setTimeout(r, 400));
  const second = await turn({ text: "[Anders] kitchen light", session_key: key, continuation: true });
  const first = await firstPart;
  assert.equal(done(first)?.continued, true);
  assert.equal(spoken(second), "Kitchen light on.");
  assert.match(askedWith("kitchen light").at(-1) ?? "", /\[Anders\] turn on the kitchen light/);
  const entry = await bridge.entries.get(key);
  const users = entry.session.messages.filter((m: any) => m.role === "user").map(textOf);
  assert.equal(users.filter((u: string) => u.includes("turn on the")).length, 1, "the first part alone was taken back");
});

test("control verdicts: end from the decision model; 'stop' meant nothing goes back to talking (I7)", async () => {
  classify.answers = (ctx) => (ctx.questions.end ? { end: { type: "bool", probability: 0.95 } } : undefined);
  const ended = await turn({ text: "[Anders] thanks that's all", session_key: "thread:t-end", satellite_id: "assist_satellite.box_1" });
  assert.equal(done(ended).control, "end");
  assert.equal(done(ended).end, true);
  classify.answers = (ctx) =>
    ctx.questions.reading
      ? { reading: { type: "choice", choice: "r4", confidence: 0.9, probabilities: { r1: 0.02, r2: 0.03, r3: 0.05, r4: 0.9 } } }
      : ctx.questions.end
        ? { end: { type: "bool", probability: 0.1 } }
        : undefined;
  const before = requests.length;
  const nothing = await turn({ text: "[Anders] stop it Max", session_key: "thread:t-end2", satellite_id: "assist_satellite.box_1", while_speaking: true });
  assert.equal(done(nothing).control, "resume_speaking");
  assert.equal(requests.length, before, "nothing for the agent to answer");
  classify.answers = undefined;
});

test("a notice says its thread and whether it expects an answer; it goes to the latest device (I4, #18)", async () => {
  classify.answers = (ctx) => (ctx.questions.expects ? { expects: { type: "bool", probability: 0.8 } } : undefined);
  const key = "thread:t-notice";
  await turn({ text: "hi", session_key: key, satellite_id: "assist_satellite.box_1", conversation_id: "01AAA" });
  await turn({ text: "hi again", session_key: key, satellite_id: "assist_satellite.box_2", conversation_id: "01BBB" });
  const entry = await bridge.entries.get(key);
  const ok = await bridge.onHamster({ id: "j7", type: "lights", task: "on", status: "done", result: "on", origin: { sessionId: entry.session.sessionId } });
  assert.equal(ok, true, "I8: delivered");
  const n = await until(() => events.find((e) => e.t === "notice" && e.ref === "j7"));
  assert.equal(n.thread, "t-notice");
  assert.equal(n.expects_answer, true);
  assert.equal(n.satellite_id, "assist_satellite.box_2");
  assert.equal(n.conversation_id, "01BBB");
  const all = (await call("GET", "/v1/trace?since=0")).events;
  const job = all.find((e: any) => e.type === "agent.job" && e.job === "j7");
  assert.ok(job, JSON.stringify(all.filter((e: any) => e.type === "agent.job")));
  assert.equal(job.reported, true);
  assert.equal(job.thread, "t-notice");
  classify.answers = undefined;
});

test("a wake-up waits for its conversation's own turn, and goes back to its thread (#12, #18)", async () => {
  const key = "thread:t-wake";
  await turn({ text: "hi", session_key: key, satellite_id: "assist_satellite.box_1" });
  const own = bridge.ownTurn(key, "SLOWREPORT now");
  await new Promise((r) => setTimeout(r, 200));
  await bridge.fireWakeup({ id: "w1", at: Date.now(), note: "dentist", created: Date.now() - 60_000, session_key: key });
  await own;
  const w = await until(() => events.find((e) => e.t === "wakeup" && e.wakeup_id === "w1"));
  assert.equal(w.text, "Time for the dentist! Ready?");
  assert.equal(w.session_key, key);
  assert.equal(w.thread, "t-wake");
  assert.equal(w.satellite_id, "assist_satellite.box_1");
  assert.equal(w.failed, undefined);
});

test("an early answer adopted by a new conversation takes the request's key everywhere (#30)", async () => {
  bridge.applyTuning({ tuning: { answer: { early: true } } });
  // no conversation used in the last two minutes may exist, or a new early session is not started
  for (const p of bridge.entries.values()) (await p).lastUsed = 0;
  assert.equal(await bridge.prepare("[unknown voice] what's up", 1), true);
  const lines = await turn({ text: "[unknown voice 3f2a] what's up", session_key: "thread:t-early" });
  assert.equal(spoken(lines), "OK.");
  const entry = await bridge.entries.get("thread:t-early");
  assert.ok(entry);
  assert.equal(entry.key, "thread:t-early");
  assert.equal(bridge.sessionKeys.get(entry.session.sessionId), "thread:t-early");
  assert.ok(![...bridge.entries.keys()].some((k: string) => k.startsWith("early:")));
  bridge.applyTuning({ tuning: {} });
});

test("POST /v1/decide: 404 without a decision model, p or readings with one (I5)", async () => {
  let r = await fetch(`${base}/v1/decide`, { method: "POST", headers: auth, body: JSON.stringify({ question: "end", text: "bye" }) });
  assert.equal(r.status, 404);
  classify.answers = (ctx) =>
    ctx.questions.reading
      ? { reading: { type: "choice", choice: "r1", confidence: 0.9, probabilities: { r1: 0.7, r2: 0.3 } } }
      : { end: { type: "bool", probability: 0.4 } };
  assert.deepEqual(await call("POST", "/v1/decide", { question: "end", text: "bye", context: "Anything else?" }), { p: 0.4 });
  const w = await call("POST", "/v1/decide", { question: "stop_meaning", text: "stop", readings: ["the TV", "your talking"] });
  assert.deepEqual(w.readings.map((x: any) => x.reading), ["the TV", "your talking"]);
  r = await fetch(`${base}/v1/decide`, { method: "POST", headers: auth, body: JSON.stringify({ question: "x", text: "bye" }) });
  assert.equal(r.status, 400);
  classify.answers = undefined;
});

test("a turn must say where it comes from; with refuseLocal the bridge's own machine is refused", async () => {
  let r = await fetch(`${base}/v1/turn`, { method: "POST", headers: auth, body: JSON.stringify({ text: "turn on the lights" }) });
  assert.equal(r.status, 400);
  // the tests' client is on this machine: refused once refuseLocal is on (health stays open)
  const { isOwnAddress } = await import("../src/server.ts");
  assert.ok(isOwnAddress("127.0.0.1") && isOwnAddress("::1"));
  assert.ok(isOwnAddress("172.18.0.2", { eth0: [{ address: "172.18.0.2" } as never] }));
  assert.ok(!isOwnAddress("10.100.150.100", { eth0: [{ address: "172.18.0.2" } as never] }));
  const { loadConfig } = await import("../src/config.ts");
  const cfg = { ...loadConfig({ PI_BRIDGE_TOKEN: "t".repeat(20), PI_BRIDGE_REFUSE_LOCAL: "1" }, "/nonexistent.json") };
  assert.equal(cfg.refuseLocal, true);
  const { createServer } = await import("../src/server.ts");
  const strict = createServer(cfg, bridge, { info() {}, error() {} });
  await new Promise<void>((ok) => strict.listen(0, "127.0.0.1", ok));
  const at = `http://127.0.0.1:${(strict.address() as { port: number }).port}`;
  try {
    r = await fetch(`${at}/v1/turn`, { method: "POST", headers: auth, body: JSON.stringify({ text: "hi", session_key: "thread:t-self" }) });
    assert.equal(r.status, 403);
    r = await fetch(`${at}/v1/health`, { headers: auth });
    assert.equal(r.status, 200);
  } finally {
    strict.closeAllConnections();
    strict.close();
  }
});

test("hideSecrets takes the token out of the environment; loadConfig still finds it", async () => {
  const { hideSecrets, loadConfig } = await import("../src/config.ts");
  const had = process.env.PI_BRIDGE_TOKEN;
  process.env.PI_BRIDGE_TOKEN = "s".repeat(20);
  hideSecrets();
  assert.equal(process.env.PI_BRIDGE_TOKEN, undefined);
  assert.equal(loadConfig(process.env, "/nonexistent.json").token, "s".repeat(20));
  if (had !== undefined) process.env.PI_BRIDGE_TOKEN = had;
});

test("a voice check: the agent is asked whether it's still the person, with no 'who are you' note as well", async () => {
  await turn({ text: "[Anders] VCHECK1 the lights", session_key: "thread:t-vcheck" });
  await turn({ text: "[unknown voice 77aa] VCHECK2 and the kitchen", session_key: "thread:t-vcheck", voice_check: { expected: "Anders" } });
  const asked = askedWith("VCHECK2").at(-1)!;
  assert.match(asked, /is that still you, Anders\?/);
  assert.doesNotMatch(asked, /ask who is speaking/);
});

test("the memory section carries no clock time (every new conversation would re-read the prompt)", async () => {
  const { stableMemoryStamp } = await import("../src/server.ts");
  const a = stableMemoryStamp("x\n(Snapshot session_start at 2026-12-04 00:57:21. Use memory_read.)");
  const b = stableMemoryStamp("x\n(Snapshot session_start at 2026-12-04 01:02:03. Use memory_read.)");
  assert.equal(a, b);
  assert.match(a, /Use memory_read/);
});
