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

test("what the assistant waits for: hamsters out, its own background work in this conversation", () => {
  const now = 1_000_000;
  const jobs = [
    { id: "a1", type: "news", status: "running", task: "The news, please.", created: now - 70_000, started: now - 65_000, origin: { sessionId: "s1" } },
    { id: "b2", type: "nerd", status: "queued", task: "Why is the sky blue?", created: now - 5_000, origin: { sessionId: "s2" } },
    { id: "c3", type: "news", status: "done", task: "old", created: 0 },
  ];
  const tasks = [
    { session_key: "conversation:x", state: "running", started: now - 30_000, tool: "web_search: weather" },
    { session_key: "conversation:y", state: "running", started: now - 30_000 },
  ];
  const note = waitingNote(jobs, tasks, "conversation:x", "s1", now);
  assert.match(note, /^\[Waiting for: hamster news \(job a1, running 65 s\): "The news, please\."/);
  assert.match(note, /hamster nerd \(job b2, queued 5 s, sent in another conversation\)/);
  assert.match(note, /your own earlier answer, still working in the background \(30 s, now: web_search: weather\)/);
  assert.doesNotMatch(note, /c3|conversation:y/);
  assert.match(note, /don't do them again/);
  assert.equal(waitingNote([], [], "k", undefined, now), "");
});

test("the waiting note is not part of what the user said (history, summaries)", async () => {
  const { stripContext } = await import("../src/memory.ts");
  const note = waitingNote([{ id: "a1", type: "news", status: "running", task: "x [y]", created: 0 }], [], "k", undefined, 5000);
  assert.equal(stripContext(`[Time: 10:30] ${note} [Anders] Hi there`), "[Anders] Hi there");
});
