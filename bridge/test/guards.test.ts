import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryGuard, shouldDetach, waitingNote } from "../src/guards.ts";

test("a turn goes on in the background while a tool works, not while the model is slow or talking", () => {
  const base = { started: 0, budgetMs: 20_000, lastTextAt: 0 };
  // within the budget: never
  assert.equal(shouldDetach({ ...base, now: 19_000, toolsRunning: 1 }), false);
  // past it, a tool working: yes
  assert.equal(shouldDetach({ ...base, now: 21_000, toolsRunning: 1 }), true);
  // past it, the model still reading its prompt (no tool): wait, up to three times the budget
  assert.equal(shouldDetach({ ...base, now: 45_000, toolsRunning: 0 }), false);
  assert.equal(shouldDetach({ ...base, now: 61_000, toolsRunning: 0 }), true);
  // never in the middle of a sentence
  assert.equal(shouldDetach({ ...base, now: 30_000, lastTextAt: 29_500, toolsRunning: 1 }), false);
});

test("long-term memory is only added to", () => {
  assert.match(String(memoryGuard("memory_write", { target: "long_term", mode: "overwrite", content: "x" })), /append/);
  assert.equal(memoryGuard("memory_write", { target: "long_term", mode: "append", content: "x" }), undefined);
  assert.equal(memoryGuard("memory_write", { target: "scratchpad", mode: "overwrite" }), undefined);
  assert.equal(memoryGuard("memory_write", { content: "x" }), undefined, "append is the default");
  assert.match(String(memoryGuard("write", { path: "/home/node/.pi/agent/memory/MEMORY.md" })), /memory_write/);
  assert.match(String(memoryGuard("edit", { path: "memory/MEMORY.md" })), /memory_write/);
  assert.equal(memoryGuard("write", { path: "/workspace/notes.md" }), undefined);
  assert.equal(memoryGuard("bash", { command: "ls" }), undefined);
});

test("what the assistant waits for: only this conversation's work, also jobs whose report is still on its way (#14, #15)", () => {
  const now = 1_000_000;
  const jobs = [
    { id: "a1", type: "news", status: "running", task: "The news, please.", created: now - 70_000, started: now - 65_000, origin: { sessionId: "s1" } },
    { id: "b2", type: "nerd", status: "queued", task: "Why is the sky blue?", created: now - 5_000, origin: { sessionId: "s2" } },
    { id: "c3", type: "news", status: "done", task: "old", created: 0, reported: true, origin: { sessionId: "s1" } },
    { id: "d4", type: "lights", status: "done", task: "Kitchen on", created: now - 9_000, reported: false, origin: { sessionId: "s1" } },
    { id: "e5", type: "lights", status: "done", task: "Hall off", created: now - 9_000, reported: false, dropped: "too old", origin: { sessionId: "s1" } },
    { id: "f6", type: "art", status: "done", task: "A cat", created: now - 9_000, reported: true, origin: { sessionFile: "/x.jsonl" } },
  ];
  const tasks = [
    { session_key: "conversation:x", state: "running", started: now - 30_000, tool: "web_search: weather" },
    { session_key: "conversation:y", state: "running", started: now - 30_000 },
  ];
  const note = waitingNote(jobs, tasks, { key: "conversation:x", sessionId: "s1", sessionFile: "/x.jsonl", reporting: new Set(["f6"]) }, now);
  assert.match(note, /^\[Waiting for: hamster news \(job a1, running 65 s\): "The news, please\."/);
  // another conversation's job is not this one's business (#15)
  assert.doesNotMatch(note, /b2|sky/);
  // done, report not delivered yet (or being delivered now): still on its way (#14)
  assert.match(note, /hamster lights \(job d4, done; its report is on its way to you\)/);
  assert.match(note, /job f6, done; its report is on its way/);
  assert.match(note, /your own earlier answer, still working in the background \(30 s, now: web_search: weather\)/);
  assert.doesNotMatch(note, /c3|e5|conversation:y/);
  assert.match(note, /don't do them again/);
  assert.equal(waitingNote([], [], { key: "k" }, now), "");
});

test("the waiting note is not part of what the user said (history, summaries)", async () => {
  const { stripContext } = await import("../src/memory.ts");
  const note = waitingNote([{ id: "a1", type: "news", status: "running", task: "x [y]", created: 0, origin: { sessionId: "s" } }], [], { key: "k", sessionId: "s" }, 5000);
  assert.equal(stripContext(`[Time: 10:30] ${note} [Anders] Hi there`), "[Anders] Hi there");
});

test("the shell tool keeps pi's implementation and says to ask first, for every task", async () => {
  const { guardedShell } = await import("../src/guards.ts");
  const run = async () => "ran";
  const t = guardedShell({ name: "bash", description: "Execute a bash command.", execute: run } as any);
  assert.equal(t.name, "bash");
  assert.equal((t as any).execute, run);
  assert.match(t.description, /first ask them whether you may use the shell for this specific task/);
  assert.match(t.description, /Ask again for every new task/);
  assert.match(t.description, /Execute a bash command\.$/);
});
