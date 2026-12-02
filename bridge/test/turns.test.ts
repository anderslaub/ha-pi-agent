import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answerSince,
  countsAsConversation,
  cutOffNote,
  dispatchedJob,
  heardAll,
  heardChars,
  InterruptionNotes,
  isConversationKey,
  sessionKeyOf,
  threadOf,
  toolsSince,
} from "../src/turns.ts";

const user = (t: string) => ({ role: "user", content: t });
const said = (t: string, tool?: string) => ({
  role: "assistant",
  content: [...(t ? [{ type: "text", text: t }] : []), ...(tool ? [{ type: "toolCall", name: tool }] : [])],
});

test("the session key comes from the request: the thread (#6, I4)", () => {
  assert.equal(sessionKeyOf({ session_key: "thread:t-1", conversation_id: "01ABC" }), "thread:t-1");
  assert.equal(sessionKeyOf({ thread: "t-2" }), "thread:t-2");
  assert.equal(sessionKeyOf({ conversation_id: "x" }), "conversation:x");
  assert.equal(sessionKeyOf({}), "default");
  assert.ok(isConversationKey("thread:t-1") && isConversationKey("conversation:x") && !isConversationKey("hamster:1"));
  assert.equal(threadOf("thread:t-9"), "t-9");
});

test("a task's answer comes from its own messages; a later follow-up never replaces it (#11)", () => {
  const messages = [user("lights off"), said("", "ha_call"), said("Lights are off."), user("you already did"), said("Yes, they are.")];
  assert.equal(answerSince(messages.slice(0, 3), 0), "Lights are off.");
  assert.equal(answerSince(messages, 3), "Yes, they are.");
  assert.equal(answerSince([user("x"), said("")], 0), "");
  assert.deepEqual(toolsSince(messages, 0), ["ha_call"]);
  // a prompt run that sent a hamster says nothing now: the report comes later (1.6)
  assert.ok(dispatchedJob(["hamster_send"]) && !dispatchedJob(["web_search"]));
});

test("cut-off note: how much of the answer was heard (#7)", () => {
  const sent = "The news today: cats won the election. Dogs demand a recount.";
  assert.equal(heardChars(sent, 1000, 1000 + 2000, 14), 28);
  assert.equal(heardChars(sent, 1000, 1000 + 60_000, 14), sent.length);
  assert.equal(heardChars("", undefined, 5, 14), 0);
  assert.equal(heardChars(sent, undefined, 5, 14), undefined);
  const note = cutOffNote({ why: "aborted", sent, heardChars: 28, at: 0 });
  assert.match(note, /cut off \(it was dropped.*after they heard about: "The news today: cats won the"/);
  assert.match(note, /don't assume they know it/);
  assert.match(cutOffNote({ why: "stopped", sent: "", heardChars: 0, at: 0 }), /before any of it was heard/);
  assert.match(cutOffNote({ why: "error", sent, at: 0 }), /how much they heard is not known/);
  assert.ok(heardAll({ why: "aborted", sent: "Hi.", heardChars: 3, at: 0 }));
});

test("memory: only conversations someone talked in count as the last conversation (#2)", () => {
  assert.equal(countsAsConversation("thread:t-1", 2), true);
  assert.equal(countsAsConversation("thread:t-1", 0), false, "nothing new since the last summary");
  assert.equal(countsAsConversation("conversation:pi-run-1", 0), false, "an automation's prompt run nobody answered");
  assert.equal(countsAsConversation("hamster:j1", 1), false);
  assert.equal(countsAsConversation("wakeup:w1", 1), false);
});

test("interruption notes are kept per session, and expire (#31)", () => {
  const n = new InterruptionNotes();
  n.set("thread:a", { text: "stop", at: 1000 });
  assert.equal(n.take("thread:b", 60_000, 2000), undefined);
  assert.equal(n.peek("thread:a", 60_000, 2000)?.text, "stop");
  assert.equal(n.take("thread:a", 60_000, 2000)?.text, "stop");
  assert.equal(n.take("thread:a", 60_000, 2000), undefined, "once");
  n.set("thread:a", { text: "old", at: 0 });
  assert.equal(n.take("thread:a", 60_000, 120_000), undefined);
});
