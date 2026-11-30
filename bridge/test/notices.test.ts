import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isUlid, MessageStore, newConversationId, openableId, passedOnNote, personOf, quietSeconds } from "../src/notices.ts";

test("Home Assistant's ULIDs are told from ids it keeps", () => {
  assert.equal(isUlid("01M8KK2WTAKC9J2H496AETZXVB"), true);
  assert.equal(isUlid("01m8kk2wtakc9j2h496aetzxvb"), true);
  assert.equal(isUlid("kattio-mx12uein-abc"), false);
  assert.equal(openableId("01M8KK2WTAKC9J2H496AETZXVB"), "pi-01M8KK2WTAKC9J2H496AETZXVB");
  assert.equal(openableId("kattio-mx12uein-abc"), "kattio-mx12uein-abc");
  assert.equal(isUlid(openableId("01M8KK2WTAKC9J2H496AETZXVB")), false);
});

test("new conversation ids are never ULIDs and never repeat", () => {
  const a = newConversationId();
  const b = newConversationId("hamster");
  assert.match(a, /^pi-msg-/);
  assert.match(b, /^pi-hamster-/);
  assert.notEqual(a, newConversationId());
  assert.equal(isUlid(a), false);
});

test("who a conversation is with: the user, else a voice known by name, else as before", () => {
  assert.equal(personOf("Anders Laub", "Jonas"), "Anders Laub");
  assert.equal(personOf(undefined, "Jonas"), "Jonas");
  assert.equal(personOf(null, "?", "Magnus"), "Magnus");
  assert.equal(personOf("  ", undefined), undefined);
});

test("quiet seconds", () => {
  assert.equal(quietSeconds(undefined), undefined);
  assert.equal(quietSeconds(1000, 61_400), 60);
  assert.equal(quietSeconds(5000, 1000), 0);
});

test("a message passed on is kept until the receiver answers, once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notices-"));
  const store = new MessageStore(path.join(dir, "m.json"));
  store.add("pi-msg-1", { to: "Jonas", from: "Anders", text: "Dinner at six", created: 1000 }, 1000);
  const m = store.take("pi-msg-1");
  assert.equal(m?.text, "Dinner at six");
  assert.equal(store.take("pi-msg-1"), undefined);
  assert.match(passedOnNote(m!, "today 17:00"), /from Anders to Jonas .*"Dinner at six".*send_message/);
});

test("old messages passed on are dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notices-"));
  const store = new MessageStore(path.join(dir, "m.json"));
  store.add("old", { to: "A", text: "x", created: 0 }, 0);
  store.add("new", { to: "B", text: "y", created: MessageStore.KEEP_MS + 10 }, MessageStore.KEEP_MS + 10);
  assert.equal(store.take("old"), undefined);
  assert.equal(store.take("new")?.to, "B");
});
