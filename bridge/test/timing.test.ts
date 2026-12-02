import assert from "node:assert/strict";
import { test } from "node:test";

import { TurnTiming } from "../src/timing.ts";

test("turn timing records model calls, tools and the longest gap between spoken pieces", async () => {
  const t = new TurnTiming();
  t.llmStart();
  t.llmDelta(0); // thinking
  t.llmDelta(5);
  t.textSent();
  t.toolStart("a", "bash");
  await new Promise((r) => setTimeout(r, 30));
  t.toolEnd("a");
  t.llmEnd();
  t.llmDelta(3); // a new call without message_start
  t.textSent();
  const j = t.toJSON();
  assert.equal(j.llm.length, 2);
  assert.equal(j.llm[0].chars, 5);
  assert.ok(j.llm[0].first_token !== undefined && j.llm[0].first_text !== undefined);
  assert.equal(j.tools[0].name, "bash");
  assert.ok((j.tools[0].ms ?? 0) >= 25);
  assert.equal(j.text_pieces, 2);
  assert.ok(j.longest_text_gap >= 25);
});

test("the timing line counts text sent at the final flush (#33)", async () => {
  const { timingLine, speechMs } = await import("../src/timing.ts");
  const t = new TurnTiming();
  t.llmStart();
  t.llmEnd();
  assert.match(timingLine(t), /no text/);
  t.textSent(0);
  assert.match(timingLine(t), /no text/, "nothing was sent");
  t.textSent(12); // all the text came at the flush
  t.done = t.now();
  assert.match(timingLine(t), /first text [\d.]+s \(1 pieces\)/);
  assert.equal(speechMs("x".repeat(28), 14), 2000);
});
