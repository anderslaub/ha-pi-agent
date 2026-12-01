import assert from "node:assert/strict";
import test from "node:test";
import { PeopleRouter, personId, speechMs } from "../src/people.ts";

const A = "assist_satellite.box_1";
const B = "assist_satellite.box_2";

test("people: a person's conversation is theirs, not the device's", () => {
  const r = new PeopleRouter(30_000, 8_000);
  const route = r.route({ device: A, deviceKey: `device:${A}`, person: "Anders Laub", heard: "how are you", now: 0 });
  assert.deepEqual(route, { kind: "here", key: "person:anders" });
  assert.equal(personId("anders"), personId("Anders Laub"));
});

test("people: while active on one device, the same person on another is ignored; after 30 s quiet it moves", () => {
  const r = new PeopleRouter(30_000, 8_000);
  r.taken(A, "person:anders", "Anders", "turn on the light", 0);
  r.answered(A, "person:anders", 5_000); // the answer is spoken until 5 s
  assert.deepEqual(r.route({ device: B, deviceKey: `device:${B}`, person: "Anders", heard: "and the kitchen", now: 20_000 }), {
    kind: "elsewhere",
    device: A,
    why: "person",
  });
  // still answering: active however long it takes
  assert.equal(
    r.route({ device: B, deviceKey: `device:${B}`, person: "Anders", heard: "hello", now: 60_000, busy: (k) => k === "person:anders" }).kind,
    "elsewhere",
  );
  const moved = r.route({ device: B, deviceKey: `device:${B}`, person: "Anders", heard: "hello", now: 36_000 });
  assert.deepEqual(moved, { kind: "here", key: "person:anders", moved: A });
  r.taken(B, "person:anders", "Anders", "hello", 36_000);
  // now box 1 is the other device
  assert.equal(r.route({ device: A, deviceKey: `device:${A}`, person: "Anders", heard: "x", now: 40_000 }).kind, "elsewhere");
});

test("people: someone else can talk on the other device at the same time", () => {
  const r = new PeopleRouter(30_000, 8_000);
  r.taken(A, "person:anders", "Anders", "turn on the light", 0);
  assert.deepEqual(r.route({ device: B, deviceKey: `device:${B}`, person: "Jonas", heard: "what time is it", now: 1_000 }), {
    kind: "here",
    key: "person:jonas",
  });
});

test("people: the same words on a second device are overheard, whoever said them", () => {
  const r = new PeopleRouter(30_000, 8_000);
  r.taken(A, "person:anders", "Anders", "Just say something", 0);
  assert.deepEqual(r.route({ device: B, deviceKey: `device:${B}`, heard: "just say something", now: 2_000 }), {
    kind: "elsewhere",
    device: A,
    why: "same words",
  });
  // later the same words are a new request
  assert.equal(r.route({ device: B, deviceKey: `device:${B}`, heard: "just say something", now: 20_000 }).kind, "here");
});

test("people: an unknown voice stays in the device's conversation (a follow-up without a label too)", () => {
  const r = new PeopleRouter(30_000, 8_000);
  assert.deepEqual(r.route({ device: A, deviceKey: `device:${A}`, heard: "hi", now: 0 }), { kind: "here", key: `device:${A}` });
  r.taken(A, "person:anders", "Anders", "hi", 0);
  assert.deepEqual(r.route({ device: A, deviceKey: `device:${A}`, heard: "and then", now: 10_000 }), {
    kind: "here",
    key: "person:anders",
  });
  assert.deepEqual(r.route({ device: A, deviceKey: `device:${A}`, heard: "who are you", now: 60_000 }), {
    kind: "here",
    key: `device:${A}`,
  });
});

test("people: speech time estimate", () => {
  assert.equal(speechMs("x".repeat(140)), 10_000);
});
