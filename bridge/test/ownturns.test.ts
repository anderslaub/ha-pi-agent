/**
 * The assistant speaking by itself, with a real bridge and pi session against a fake model: a prompt run from
 * outside (POST /v1/prompt) becomes one notice of kind `prompt` (none for [quiet]), and a finished hamster wakes
 * the assistant in the conversation that sent it (one notice of kind `hamster`).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promptText, readPromptFile, saysNothing, withData, wrapPrompt } from "../src/runprompt.ts";

test("prompt files: in the folder or its prompts/ folder, .md optional, nothing outside", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "run-cwd-"));
  fs.writeFileSync(path.join(cwd, "HEARTBEAT.md"), "Look around.");
  fs.mkdirSync(path.join(cwd, "prompts"));
  fs.writeFileSync(path.join(cwd, "prompts", "dreaming.md"), "Dream.");
  assert.equal(readPromptFile(cwd, "HEARTBEAT.md"), "Look around.");
  assert.equal(readPromptFile(cwd, "HEARTBEAT"), "Look around.");
  assert.equal(readPromptFile(cwd, "dreaming"), "Dream.");
  assert.throws(() => readPromptFile(cwd, "../etc/passwd"), /assistant's folder/);
  assert.throws(() => readPromptFile(cwd, "/etc/passwd"), /assistant's folder/);
  assert.throws(() => readPromptFile(cwd, "nope"), /no prompt file/);
});

test("data: {name} placeholders filled, the rest listed under the prompt", () => {
  assert.equal(withData("Hi {who}.", undefined), "Hi {who}.");
  assert.equal(withData("Welcome {who} home, {who}.", { who: "Jonas" }), "Welcome Jonas home, Jonas.");
  assert.equal(
    withData("Dream about {day}.", { day: "2026-11-30", room: "kitchen", lux: 12, tags: ["a"] }),
    'Dream about 2026-11-30.\n\nDetails:\n- room: kitchen\n- lux: 12\n- tags: ["a"]',
  );
  assert.throws(() => withData("x", ["a"]), /mapping/);
  assert.throws(() => withData("x", { "no spaces": 1 }), /data names/);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "run-cwd-"));
  fs.writeFileSync(path.join(cwd, "HOME.md"), "{who} came home.");
  assert.equal(promptText(cwd, { file: "HOME", data: { who: "Anders" } }), "Anders came home.");
});

test("the wrapped prompt says who it is for and how to stay quiet", () => {
  assert.match(wrapPrompt("Check.", { title: "Heartbeat" }), /^\[Heartbeat: started by yourself[\s\S]*Check\.[\s\S]*\[quiet\][\s\S]*owner/);
  assert.match(wrapPrompt("Welcome.", { person: "Anders" }), /run for Anders[\s\S]*reaches Anders/);
  assert.ok(saysNothing("[quiet]"));
  assert.ok(saysNothing(" [Quiet]. "));
  assert.ok(saysNothing(""));
  assert.ok(!saysNothing("Good morning, it's raining."));
});

// ------------------------------------------------------------------------------------------ a real bridge

function sse(res: http.ServerResponse, text: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.write(chunk({ role: "assistant", content: text }));
  res.write(chunk({}, "stop"));
  res.end("data: [DONE]\n\n");
}

/** What the fake model answers, by what the last user message says */
function answer(last: string): string {
  if (last.includes("Stay quiet")) return "[quiet]";
  if (last.includes("[Hamster news")) return "The news: **cats** won, says [the paper](https://n.example).";
  if (last.includes("Look around")) return "All is calm at home.";
  if (last.includes("Take your time")) return "Done, slowly.";
  return "Good morning, Anders!";
}

let server: http.Server;
let bridge: any;
/** the last user message of every model request */
const asked: string[] = [];
const notices: any[] = [];
let cwd: string;

before(async () => {
  server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      const users = (body.messages ?? []).filter((m: any) => m.role === "user");
      const last = users.at(-1);
      const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      asked.push(text);
      if (text.includes("Take your time")) setTimeout(() => sse(res, answer(text)), 2000);
      else sse(res, answer(text));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-agent-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "run-ws-"));
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } },
    }),
  );
  fs.writeFileSync(path.join(cwd, "HEARTBEAT.md"), "Look around the house.");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { Bridge } = await import("../src/server.ts");
  const { loadConfig } = await import("../src/config.ts");
  const cfg = loadConfig(
    { PI_BRIDGE_TOKEN: "t".repeat(20), PI_BRIDGE_MODEL: "fake/m", PI_BRIDGE_CWD: cwd, PI_BRIDGE_WARMUP: "0" },
    path.join(agentDir, "none.json"),
  );
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  bridge = new Bridge(cfg, quiet as never);
  const publish = bridge.events.publish.bind(bridge.events);
  bridge.events.publish = (ev: any, ...rest: any[]) => {
    if (ev.t === "notice") notices.push(ev);
    publish(ev, ...rest);
  };
});

after(async () => {
  await bridge?.close();
  server?.close();
});

async function nextNotice(count: number, ms = 20_000): Promise<any> {
  const end = Date.now() + ms;
  while (notices.length < count && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return notices[count - 1];
}

test("a prompt run for a person: started at once, then one notice of kind prompt in a new conversation", async () => {
  const r = await bridge.runPrompt({ text: "Wish Anders good morning.", person: "Anders", title: "Morning" });
  assert.equal(r.started, true);
  assert.match(r.conversation_id, /^pi-run-/);
  const n = await nextNotice(1);
  assert.ok(n, "no notice");
  assert.equal(n.kind, "prompt");
  assert.equal(n.text, "Good morning, Anders!");
  assert.equal(n.person, "Anders");
  assert.equal(n.started_by, "person");
  assert.equal(n.title, "Morning");
  assert.equal(n.prompt, "Wish Anders good morning.");
  assert.equal(n.conversation_id, r.conversation_id);
  assert.equal(n.open_conversation_id, r.conversation_id);
});

test("a prompt file started by itself; [quiet] publishes nothing", async () => {
  const r = await bridge.runPrompt({ file: "HEARTBEAT", title: "Heartbeat" });
  const n = await nextNotice(2);
  assert.equal(n.conversation_id, r.conversation_id);
  assert.equal(n.text, "All is calm at home.");
  assert.equal(n.started_by, "self");
  assert.equal(n.person, undefined);
  assert.equal(n.prompt, undefined);

  await bridge.runPrompt({ text: "Stay quiet, please." });
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(notices.length, 2);
  await assert.rejects(bridge.runPrompt({ file: "missing" }), /no prompt file/);
  await assert.rejects(bridge.runPrompt({}), /text or a file/);
});

test("only_if_idle: not while a conversation is going on", async () => {
  assert.equal(await bridge.busy(Date.now() + 120_000), false);
  for (const p of bridge.entries.values()) (await p).lastRequest = Date.now();
  assert.deepEqual(await bridge.runPrompt({ text: "x", only_if_idle: true }), { started: false, reason: "busy" });
  for (const p of bridge.entries.values()) (await p).lastRequest = undefined;
});

test("a finished hamster wakes the assistant in the conversation that sent it", async () => {
  const first = notices[0];
  let listener!: (job: any) => Promise<boolean>;
  let traced!: (ev: any) => void;
  (globalThis as any)[Symbol.for("pi-hamsters")] = {
    onFinished: (fn: any) => {
      listener = fn;
      return () => undefined;
    },
    onEvent: (fn: any) => {
      traced = fn;
      return () => undefined;
    },
    describe: (job: any) => `[Hamster news, job ${job.id}: done]\n${job.result}`,
  };
  // hooked when a session is made
  await bridge.runPrompt({ text: "Stay quiet, please." });
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(listener, "the bridge didn't listen to the hamsters");
  // I8: the listener says the report reached its conversation
  assert.equal(await listener({ id: "j1", type: "news", task: "news", status: "done", result: "Cats won.", origin: { sessionId: first.session_id } }), true);
  const n = await nextNotice(3);
  assert.equal(n.kind, "hamster");
  assert.equal(n.conversation_id, first.conversation_id);
  assert.equal(n.person, "Anders");
  assert.equal(n.ref, "j1");
  assert.equal(n.text, "The news: cats won, says the paper.");
  assert.equal(n.display, "The news: **cats** won, says [the paper](https://n.example).");

  // its trace on /v1/events: started and done for everyone (kept), steps only for listeners that asked for details
  const closers: (() => void)[] = [];
  const listen = (detail: boolean) => {
    const lines: any[] = [];
    const res = { write: (l: string) => lines.push(JSON.parse(l)), on: (_e: string, fn: () => void) => closers.push(fn) } as any;
    bridge.events.attach(res, bridge.events.lastId, detail);
    return lines;
  };
  const plain = listen(false);
  const full = listen(true);
  const origin = { origin_session_id: first.session_id };
  traced({ phase: "started", job_id: "j2", type: "news", task: "news", model: "fake/m", waited_ms: 0, ...origin });
  traced({ phase: "step", job_id: "j2", type: "news", n: 1, t_ms: 5, kind: "tool", name: "web", args: "{}", result: "x", ms: 3 });
  traced({ phase: "done", job_id: "j2", type: "news", status: "done", total_ms: 9, steps: 1, tokens_in: 0, tokens_out: 0, cost: 0, ...origin });
  assert.deepEqual(plain.map((e) => e.phase), ["started", "done"]);
  assert.deepEqual(full.map((e) => e.phase), ["started", "step", "done"]);
  assert.ok(full.every((e) => e.t === "hamster" && e.job_id === "j2"));
  assert.equal(full[0].conversation_id, first.conversation_id);
  assert.equal(typeof full[0].id, "number");
  assert.equal(full[1].id, undefined, "a step is not kept");
  assert.equal(full[1].name, "web");
  for (const close of closers) close();
});

test("a hamster back while its conversation is still answering: reported after that, never lost", async () => {
  let listener!: (job: any) => Promise<boolean>;
  const running: any[] = [{ id: "j9", type: "nerd", status: "running", task: "Why is the sky blue?", created: Date.now() - 5000, started: Date.now() - 4000, origin: {} }];
  (globalThis as any)[Symbol.for("pi-hamsters")] = {
    onFinished: (fn: any) => {
      listener = fn;
      return () => undefined;
    },
    onEvent: () => () => undefined,
    list: () => running,
    describe: (job: any) => `[Hamster news, job ${job.id}: done]\n${job.result}`,
  };
  bridge.hamstersHooked = false;
  const before = notices.length;
  // a prompt run whose answer takes a while
  const r = await bridge.runPrompt({ text: "Take your time, please.", person: "Anders" });
  const entry = await bridge.entries.get(`conversation:${r.conversation_id}`);
  for (let i = 0; i < 100 && !entry.session.isStreaming; i++) await new Promise((res) => setTimeout(res, 20));
  assert.ok(entry.session.isStreaming, "the prompt run should still be answering");
  running[0].origin.sessionId = entry.session.sessionId; // a job this conversation sent
  assert.ok(listener, "the bridge didn't listen to the hamsters");
  // the hamster sent from it comes back now
  await listener({ id: "j3", type: "news", task: "news", status: "done", result: "Cats won.", origin: { sessionId: entry.session.sessionId } });
  const a = await nextNotice(before + 1);
  const b = await nextNotice(before + 2);
  assert.deepEqual([a?.kind, b?.kind], ["prompt", "hamster"]);
  assert.equal(a.text, "Done, slowly.");
  assert.equal(b.ref, "j3");
  assert.equal(b.conversation_id, r.conversation_id);
  // every turn says what is still on its way
  const report = asked.findLast((t) => t.includes("[Hamster news, job j3"));
  assert.match(report ?? "", /\[Waiting for: hamster nerd \(job j9, running \d+ s/);
});
