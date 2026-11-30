import { test } from "node:test";
import assert from "node:assert/strict";
import { hamsterLogLine, isDetail } from "../src/hamstertrace.ts";
import { TurnTiming, timingLine } from "../src/timing.ts";

test("hamster trace log lines: started, steps, done, with times and tokens", () => {
  const base = { job_id: "ab12", type: "news" };
  assert.equal(
    hamsterLogLine({ ...base, phase: "started", model: "o/m", waited_ms: 1200, task: "Latest\nnews" }, "conversation:x"),
    'hamster news#ab12 started: model o/m, waited 1.2s, sent from conversation:x: "Latest news"',
  );
  assert.equal(
    hamsterLogLine({ ...base, phase: "step", t_ms: 3200, kind: "assistant", model: "o/m", ms: 1500, tokens_in: 900, tokens_out: 40, cost: 0.0012, stop: "toolUse", tool_calls: [{ name: "web", args: "{}" }] }),
    "hamster news#ab12 +3.2s model o/m 1.5s, 900→40 tokens, $0.0012, calls web",
  );
  assert.equal(
    hamsterLogLine({ ...base, phase: "step", t_ms: 4000, kind: "tool", name: "web", ms: 800, args: '{"q":"x"}', result: "a\nb", failed: true }),
    'hamster news#ab12 +4.0s tool web 0.8s FAILED: {"q":"x"} -> "a b"',
  );
  assert.equal(
    hamsterLogLine({ ...base, phase: "done", status: "failed", total_ms: 9000, run_ms: 8000, turns: 2, steps: 4, tokens_in: 0, tokens_out: 0, cost: 0, error: "timeout" }),
    "hamster news#ab12 failed after 9.0s (ran 8.0s), 2 turn(s), 4 step(s): timeout",
  );
  assert.ok(isDetail({ ...base, phase: "step" }));
  assert.ok(!isDetail({ ...base, phase: "done" }));
});

test("a turn's timing in one line", () => {
  const t = new TurnTiming();
  t.session_ready = 5;
  t.llmStart();
  t.llmDelta(10);
  t.textSent();
  t.llmEnd();
  t.toolStart("1", "web");
  t.toolEnd("1");
  t.done = 1000;
  assert.match(timingLine(t), /^total 1\.00s, first text \d\.\d\ds \(1 pieces\), model 1: .*10 chars, tool web \d\.\d\ds at/);
});
