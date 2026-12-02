import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearlyAhead,
  decisionContext,
  describeReadings,
  expectsAnswerFallback,
  parseDecide,
  QUESTIONS,
  readDecision,
  STOP_CONTROL,
} from "../src/decide.ts";

test("decide: every question has a classifier question; requests are checked (I5)", () => {
  for (const question of QUESTIONS) {
    const req = parseDecide({ question, text: "[Anders] stop", context: "The weather is" });
    const plan = decisionContext(req);
    assert.ok(Object.keys(plan.ctx.questions).includes(plan.answer), question);
  }
  assert.throws(() => parseDecide({ question: "turn_end" }), /text/);
  assert.throws(() => parseDecide({ question: "nope", text: "x" }), /question must be/);
  assert.throws(() => parseDecide({ text: "x", readings: ["one"] }), /two readings/);
  assert.equal(parseDecide({ text: "x", readings: ["a", "b"] }).readings?.length, 2);
});

test("decide: p for a yes/no question, a p per reading otherwise (stop_meaning has its own readings)", () => {
  const yes = parseDecide({ question: "end", text: "thanks, that's all" });
  assert.deepEqual(readDecision(yes, decisionContext(yes), { end: { type: "bool", probability: 0.91 } }), { p: 0.91 });
  const stop = parseDecide({ question: "stop_meaning", text: "[Anders] stop" });
  const plan = decisionContext(stop);
  assert.equal(plan.ctx.questions.reading.type, "choice");
  const r = readDecision(stop, plan, {
    reading: { type: "choice", choice: "r2", confidence: 0.7, probabilities: { r1: 0.1, r2: 0.7, r3: 0.15, r4: 0.05 } },
  });
  assert.ok("readings" in r);
  if ("readings" in r) {
    assert.equal(r.readings[0].reading, "quiet_listen");
    assert.equal(clearlyAhead(r.readings)?.reading, "quiet_listen");
  }
  assert.equal(STOP_CONTROL.quiet_listen, "listen");
  assert.equal(STOP_CONTROL.nothing, "resume_speaking");
  assert.equal(STOP_CONTROL.end, "end");
  assert.equal(STOP_CONTROL.stop_media, "stop_speaking");
});

test("weigh_readings: go with a reading clearly ahead, else ask", () => {
  assert.match(describeReadings([{ reading: "the TV", p: 0.8 }, { reading: "the music", p: 0.1 }]), /Most likely: "the TV"/);
  assert.match(describeReadings([{ reading: "the TV", p: 0.45 }, { reading: "the music", p: 0.4 }]), /Ask the person/);
  assert.equal(clearlyAhead([{ reading: "a", p: 0.55 }, { reading: "b", p: 0.5 }]), undefined);
});

test("expects_answer without a decision model: a question asks for a reply", () => {
  assert.equal(expectsAnswerFallback("The news is in. Want more?"), true);
  assert.equal(expectsAnswerFallback("The lights are off."), false);
});
