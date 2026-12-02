import { test } from "node:test";
import assert from "node:assert/strict";
import { Lane } from "../src/lane.ts";

test("one lane per session: one holder at a time, the others wait in turn (#10-#12)", async () => {
  const lane = new Lane();
  const order: string[] = [];
  const r1 = lane.tryAcquire("turn");
  assert.ok(r1);
  assert.equal(lane.tryAcquire("own"), undefined, "nothing else while it is held");
  const own = lane.acquire("own").then((r) => {
    order.push("own");
    return r!;
  });
  const wake = lane.acquire("wakeup").then((r) => {
    order.push("wakeup");
    return r!;
  });
  assert.equal(lane.waiting, 2);
  r1!();
  (await own)();
  (await wake)();
  assert.deepEqual(order, ["own", "wakeup"]);
  assert.equal(lane.busy, false);
});

test("a waiter with a timeout gives up its place; a release counts once", async () => {
  const lane = new Lane();
  const r = lane.tryAcquire("task")!;
  assert.equal(await lane.acquire("turn", 30), undefined);
  assert.equal(lane.waiting, 0);
  lane.relabel("task2");
  assert.equal(lane.holder, "task2");
  r();
  r();
  assert.equal(lane.busy, false);
  const again = await lane.acquire("turn", 30);
  assert.ok(again);
});
