import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRIDGE_TUNING, configDefaults, lookup, parsePayload, Tuning } from "../src/tuning.ts";
import { expireTraceFiles, TraceLog } from "../src/trace.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tuning-"));

test("tuning: nested sections, the installation's setting, else the contract's default (I1)", () => {
  assert.equal(lookup({ turn: { end: { complete_p: 0.8 } } }, "turn.end.complete_p"), 0.8);
  assert.equal(lookup({ "answer.budget_s": 9 }, "answer.budget_s"), 9);
  const file = path.join(tmp(), "t.json");
  const t = new Tuning(file, configDefaults({ defaultBudgetS: 20, earlyAnswers: false }));
  assert.equal(t.hash, "");
  assert.equal(t.num("answer.budget_s"), 20, "the installation's own setting");
  assert.equal(t.num("answer.empty_retries"), 1, "the contract's default");
  assert.equal(t.num("conversation.end_p"), 0.8);
  assert.equal(t.flag("answer.early"), false);
  assert.equal(t.flag("trace.text"), true);
  const r = t.apply({ version: 1, hash: "a1b2c3d4", tuning: { answer: { budget_s: 7, early: true }, conversation: { end_p: "0.9" }, turn: { x: 1 } } });
  assert.equal(r.hash, "a1b2c3d4");
  assert.equal(t.num("answer.budget_s"), 7);
  assert.equal(t.num("conversation.end_p"), 0.9);
  assert.equal(t.flag("answer.early"), true);
  // kept on disk: a restart has it
  const again = new Tuning(file);
  assert.equal(again.hash, "a1b2c3d4");
  assert.equal(again.num("answer.budget_s"), 7);
  assert.deepEqual(again.current.tuning.turn, { x: 1 }, "keys of others are kept, not used");
  assert.equal(Object.keys(t.effective()).length, Object.keys(BRIDGE_TUNING).length);
});

test("tuning payloads are checked; a missing hash is made", () => {
  assert.throws(() => parsePayload([]), /object/);
  assert.throws(() => parsePayload({ tuning: [] }), /sections/);
  assert.throws(() => parsePayload({ version: 0, tuning: {} }), /version/);
  assert.match(parsePayload({ tuning: { a: 1 } }).hash, /^[0-9a-f]{8}$/);
});

test("trace: seq, tuning hash, since; words left out with trace.text false; old files go (I3)", () => {
  const dir = tmp();
  let text = true;
  const log = new TraceLog(dir, () => ({ hash: "h1", text, keepDays: 14 }));
  const a = log.add("agent.turn", { thread: "t-1", heard: "hello", notes: [] });
  text = false;
  const b = log.add("agent.turn", { thread: "t-1", heard: "secret", answer: "x" });
  assert.equal(a.seq, 1);
  assert.equal(a.tuning, "h1");
  assert.equal(a.heard, "hello");
  assert.equal(b.heard, undefined);
  assert.equal(b.answer, undefined);
  assert.deepEqual(log.since(1).events.map((e) => e.seq), [2]);
  assert.equal(log.since(0).seq, 2);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, files[0]), "utf8").trim().split("\n").length, 2);
  fs.writeFileSync(path.join(dir, "2020-01-01.jsonl"), "");
  assert.deepEqual(expireTraceFiles(dir, 14), ["2020-01-01.jsonl"]);
});
