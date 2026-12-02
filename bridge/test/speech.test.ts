import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechFilter, toSpeech } from "../src/speech.ts";

test("strips markdown", () => {
  assert.equal(toSpeech("## Result\nThis is **bold** and `code` and *italic*."), "Result.\nThis is bold and code and italic.");
  assert.equal(toSpeech("- one\n- two\n1. first"), "one\ntwo\n1, first");
  assert.equal(toSpeech("See [the docs](https://x.y/z) or https://example.com/a."), "See the docs or a link.");
});

test("drops code blocks and tables separators", () => {
  assert.equal(toSpeech("Here:\n```py\nprint('hi')\n```\nDone."), "Here:\nDone.");
  assert.equal(toSpeech("| a | b |\n|---|:-:|\n| 1 | 2 |"), "a, b.\n1, 2.");
});

test("keeps snake_case and math", () => {
  assert.equal(toSpeech("Set foo_bar to 2 * 3 now."), "Set foo_bar to 2 * 3 now.");
});

test("streams sentences early", () => {
  const f = new SpeechFilter();
  assert.equal(f.push("Hello **wor"), "");
  assert.equal(f.push("ld**. How are"), "Hello world.");
  assert.equal(f.push(" you?\n"), " How are you?\n");
  assert.equal(f.push("```\ncode"), "");
  assert.equal(f.push("\n```\nAfter"), "");
  assert.equal(f.flush(), "After");
  assert.equal(f.takeSkippedCode(), true);
});

test("removes emojis", () => {
  assert.equal(
    toSpeech("Those hamsters tripped me 🐹. Typical! 😹👍🏽 Next time 🇩🇰 I win 1️⃣ ❤️"),
    "Those hamsters tripped me. Typical! Next time I win 1",
  );
  const f = new SpeechFilter();
  assert.equal(f.push("🐹") + f.flush(), "");
});

test("what a model writes that is not meant to be said stays unsaid", () => {
  // seen from a small model with thinking off: stage directions, echoed labels, a tool written out
  assert.equal(
    toSpeech("The TV's on.\n\n*waits a few seconds*\n\nProbably just the TV.\n\nnot_for_me with remark"),
    "The TV's on.\n\nProbably just the TV.",
  );
  assert.equal(toSpeech('[unknown voice 122f] speaks: "What are you doing"\n\nLet me check.'), "Let me check.");
  assert.equal(toSpeech('*[unknown voice 3ae3] speaks: "The double cation experience. Must be fun"*\n\nSo.'), "So.");
  assert.equal(toSpeech('"Anders" speaks: ". I\'m honest you"\n\nHm.'), "Hm.");
  // an echoed note of the bridge goes, the rest of its line is said (#32)
  assert.equal(toSpeech("[System: the voice speaking] text\nOk."), "text\nOk.");
  assert.equal(toSpeech("[Anders] — Hey, what's up? Fine."), "Hey, what's up? Fine.");
  assert.equal(toSpeech("voice_list {}"), "");
  // ordinary text is untouched: emphasis, a sentence that names a tool, italics in a line
  assert.equal(toSpeech("I *really* mean it. I could call not_for_me, but no."), "I really mean it. I could call not_for_me, but no.");
});

test("a line that may be a stage direction is judged whole, also when streamed", () => {
  const f = new SpeechFilter();
  let out = f.push("*sighs. Stretches. Yawns");
  assert.equal(out, ""); // not spoken early: it may end in "*"
  out += f.push("*\nFine. ");
  out += f.flush();
  assert.equal(out.trim(), "Fine.");
});

test("an echoed note at the start of a line goes; the rest of the line is said (#32)", () => {
  assert.equal(toSpeech("[Time: 10:42] Sure, the lights are on."), "Sure, the lights are on.");
  assert.equal(toSpeech("[Waiting for: hamster news (job a1, running 5 s): \"news\"] The news is coming."), "The news is coming.");
  assert.equal(toSpeech("[Time: 10:42] [System: note] Fine."), "Fine.");
  assert.equal(toSpeech("[Time: 10:42]\nHello."), "Hello.");
  // streamed: spoken as soon as the note is complete, sentence by sentence
  const f = new SpeechFilter();
  assert.equal(f.push("[Time: 10:"), "");
  assert.equal(f.push("42] Sure. And"), "Sure.");
  assert.equal(f.push(" more.") + f.flush(), " And more.");
});
