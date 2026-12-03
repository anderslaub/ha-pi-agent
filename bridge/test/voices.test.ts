import { test } from "node:test";
import assert from "node:assert/strict";
import { filterVoices, parseLabels, speakerKind, stripLabels, unknownSpeakerNote, VoiceAsker } from "../src/voices.ts";
import type { UnknownVoice } from "../src/voices.ts";

test("labels are read: known names and unknown voice ids", () => {
  assert.deepEqual(parseLabels("[Anders] tænd lyset [unknown voice 3F2A] og nu til vejret"), [
    { name: "Anders", text: "tænd lyset" },
    { id: "3f2a", text: "og nu til vejret" },
  ]);
  assert.equal(parseLabels("turn on the light"), undefined);
  assert.equal(parseLabels("set a timer [for ten] minutes"), undefined);
});

test("later unknown voices are left out, the speaker and known voices stay", () => {
  const f = filterVoices("[Anders] turn on the light [unknown voice 3f2a] in other news [Ellie] and the kitchen too");
  assert.equal(f.text, "[Anders] turn on the light [Ellie] and the kitchen too");
  assert.deepEqual(f.dropped, [{ id: "3f2a", text: "in other news" }]);
  assert.deepEqual(f.speaker, { name: "Anders", text: "turn on the light" });
});

test("an unknown speaker keeps their own later stretches; other unknown voices go", () => {
  const f = filterVoices("[unknown voice aaaa] remind me at five [unknown voice bbbb] stay tuned [unknown voice aaaa] to call mom");
  assert.equal(f.text, "[unknown voice aaaa] remind me at five to call mom");
  assert.equal(f.speaker?.id, "aaaa");
});

test("text without labels passes unchanged", () => {
  assert.deepEqual(filterVoices("what's the weather"), { text: "what's the weather", dropped: [] });
  assert.equal(stripLabels("[Anders] hej [unknown voice 3f2a] med dig"), "hej med dig");
  assert.equal(stripLabels("hej"), "hej");
});

test("ask who is speaking once, and again only after a while; the service keeps when", async () => {
  const DAY = 86_400_000;
  const stored = new Map<string, UnknownVoice>([["3f2a", { id: "3f2a", count: 1, first_seen: 0, last_seen: 0 }]]);
  const client = {
    list: async () => ({ known: [], recent: [...stored.values()] }),
    asked: async (id: string) => {
      const v = stored.get(id)!;
      v.asked = now / 1000;
      return v;
    },
  };
  let now = 10 * DAY;
  const asker = new VoiceAsker(client, 30 * DAY);
  assert.equal((await asker.decide("3f2a", now)).ask, true);
  now += DAY;
  const later = await asker.decide("3f2a", now);
  assert.equal(later.ask, false);
  assert.equal(later.askedBefore, 10 * DAY);
  // a new bridge (restart) still knows: the service kept it
  assert.equal((await new VoiceAsker(client, 30 * DAY).decide("3f2a", now)).ask, false);
  now += 40 * DAY;
  assert.equal((await asker.decide("3f2a", now)).ask, true);
  // a service without the asked route: remembered in memory
  const bare = new VoiceAsker({ list: async () => ({ known: [], recent: [] }), asked: async () => { throw new Error("404"); } }, DAY);
  assert.equal((await bare.decide("beef", 0)).ask, true);
  assert.equal((await bare.decide("beef", 1000)).ask, false);

  assert.match(unknownSpeakerNote("3f2a", true), /ask who is speaking.*voice_learn \(voice "3f2a"\)/);
  assert.match(unknownSpeakerNote("3f2a", true), /the TV.*not_for_me/);
  assert.match(unknownSpeakerNote("3f2a", false), /not_for_me.*Do not ask who it is again/);
  assert.match(unknownSpeakerNote("3f2a", false, Date.now(), "TV is on."), /TV is on\. It may well be the TV/);
  assert.doesNotMatch(unknownSpeakerNote("3f2a", false), /Ask who/);
  const met = unknownSpeakerNote(
    "3f2a",
    { ask: false, voice: { id: "3f2a", count: 7, first_seen: Date.UTC(2026, 9, 3) / 1000 }, askedBefore: Date.UTC(2026, 9, 3) },
    Date.UTC(2026, 10, 23),
  );
  assert.match(met, /heard this voice before \(first on 2026-10-03, 7 times\)/);
  assert.match(met, /asked who it was on 2026-10-03/);
});

test("whose voice starts a transcript", () => {
  assert.equal(speakerKind("[Anders] hi"), "known");
  assert.equal(speakerKind("[unknown voice 3f2a] hi [Anders] yes"), "unknown");
  assert.equal(speakerKind("[?] hi"), undefined);
  assert.equal(speakerKind("hi"), undefined);
});

test("an unknown voice that opened the conversation is asked who it is, also when asked before", async () => {
  const DAY = 86_400_000;
  const asker = new VoiceAsker({ list: async () => ({ known: [], recent: [] }), asked: async () => ({ id: "3f2a" }) }, 30 * DAY);
  assert.equal((await asker.decide("3f2a", 0)).ask, true);
  assert.equal((await asker.decide("3f2a", 1000)).ask, false);
  const again = await asker.decide("3f2a", 2000, true);
  assert.equal(again.ask, true);
  const note = unknownSpeakerNote("3f2a", again, 2000, "TCL TV is on.", true);
  assert.match(note, /one short question: who is speaking\?/);
  assert.match(note, /Do not answer or do what they asked yet/);
  assert.match(note, /Do not assume or guess/);
  assert.match(note, /voice_learn \(voice "3f2a"\)/);
  assert.doesNotMatch(note, /not_for_me|TV/);
});

test("an unknown voice label without an id is no person called 'unknown voice' (#30)", async () => {
  const { parseLabels, sameFirstVoice, speakerKind } = await import("../src/voices.ts");
  const { personOf } = await import("../src/notices.ts");
  const parts = parseLabels("[unknown voice] turn on the light");
  assert.deepEqual(parts, [{ unknown: true, text: "turn on the light" }]);
  assert.equal(personOf(undefined, (parts![0] as { name?: string }).name), undefined);
  assert.equal(speakerKind("[unknown voice] hi"), "unknown");
  // the early text's id-less label and the final text's id are the same voice; a name is not
  assert.ok(sameFirstVoice("[unknown voice] hi", "[unknown voice 3f2a] hi"));
  assert.ok(!sameFirstVoice("[unknown voice] hi", "[Anders] hi"));
  assert.ok(sameFirstVoice("[Anders] hi", "[anders] hi"));
});

test("the conversation's own speaker gets no stranger note (#3)", async () => {
  const { strangerInConversation, voiceIds } = await import("../src/voices.ts");
  const speakers = new Set(["4e37"]);
  assert.equal(strangerInConversation({ id: "4e37", opening: false, speakers }), false, "it spoke as the speaker before");
  assert.equal(strangerInConversation({ id: "8536", opening: false, speakers, hint: true }), false, "the turn service says it is them");
  assert.equal(strangerInConversation({ id: "8536", opening: false, speakers }), true);
  assert.equal(strangerInConversation({ id: "8536", opening: true, speakers }), false, "opening: asked who it is instead");
  assert.deepEqual(voiceIds("[unknown voice 4e37] yeah [Anders] ok [unknown voice 8536] tv"), ["4e37", "8536"]);
});

test("voice_learn: several ids at once, and a report of exactly what was remembered (#5)", async () => {
  const { learnReport, requestedIds } = await import("../src/voices.ts");
  assert.deepEqual(requestedIds("4e37, unknown voice 8536 and [unknown voice 1a2b]"), ["4e37", "8536", "1a2b"]);
  assert.deepEqual(requestedIds(["4E37"]), ["4e37"]);
  const mixed = learnReport("Anders", [
    { voice: "4e37", ok: true, name: "Anders" },
    { voice: "9999", ok: false, why: "not heard in this conversation" },
  ]);
  assert.match(mixed, /Remembered as Anders: voice 4e37\./);
  assert.match(mixed, /Not remembered: voice 9999 \(not heard in this conversation\)/);
  assert.match(mixed, /never say more was remembered/);
  assert.match(learnReport("Anders", [{ voice: "9999", ok: false, why: "x" }]), /never say that you remembered/);
});

test("the reply to who-is-speaking is to be remembered, or asked again", async () => {
  const { awaitingNameNote } = await import("../src/voices.ts");
  assert.match(awaitingNameNote("3f2a"), /voice_learn \(voice "3f2a"\).*ask for it again/);
  assert.match(awaitingNameNote(""), /voice id from their label/);
});
