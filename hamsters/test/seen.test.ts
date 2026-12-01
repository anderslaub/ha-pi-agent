import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linkKey, markSeen } from "../src/seen.ts";
import { parseType } from "../src/types.ts";

const first = `World

Storm hits coast [AP]
TL;DR: It rained.
Link: https://apnews.com/article/storm-1?utm_source=x

Hacker News
Rust 2.0 (300 points)
TL;DR: Out.
Link: https://example.org/rust
Discussion: https://news.ycombinator.com/item?id=1`;

test("links in earlier results are marked with how often and since when", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "seen-")), "seen", "news.json");
  const t0 = Date.UTC(2026, 10, 30, 8);
  assert.equal(markSeen(first, file, t0), first, "nothing marked the first time");
  const second = `Storm hits coast, again [AP]
TL;DR: Still raining.
Link: http://www.apnews.com/article/storm-1/

New story [DR]
TL;DR: New.
Link: https://dr.dk/a`;
  const out = markSeen(second, file, t0 + 3600_000);
  assert.match(out, /^Storm hits coast, again \[AP\]\nTL;DR: Still raining\.\nLink: http:\/\/www\.apnews\.com\/article\/storm-1\/ \(seen once before, first 2026-11-30\)\n/);
  assert.match(out, /\nNew story \[DR\]\nTL;DR: New\./);
  const third = markSeen("Storm [AP]\nLink: https://apnews.com/article/storm-1", file, t0 + 7200_000);
  assert.equal(third, "Storm [AP]\nLink: https://apnews.com/article/storm-1 (seen 2 times before, first 2026-11-30)");
  // a section name without an empty line after it is not marked
  assert.equal(
    markSeen("Denmark\nStorm [AP]\nLink: https://apnews.com/article/storm-1", file, t0 + 7200_000),
    "Denmark\nStorm [AP]\nLink: https://apnews.com/article/storm-1 (seen 3 times before, first 2026-11-30)",
  );
  // the Hacker News item counts by its article, not its discussion
  assert.match(markSeen("Rust (310 points)\nLink: https://example.org/rust\nDiscussion: https://news.ycombinator.com/item?id=1", file, t0), /rust \(seen once before.*\)\nDiscussion/);
  // forgotten after a month
  assert.doesNotMatch(markSeen("Storm\nLink: https://apnews.com/article/storm-1", file, t0 + 40 * 86_400_000), /seen/);
});

test("the same article whatever the link's dressing; queries that matter are kept", () => {
  assert.equal(linkKey("https://www.dr.dk/nyheder/a/?utm_medium=x#top"), linkKey("http://dr.dk/nyheder/a"));
  assert.notEqual(linkKey("https://news.ycombinator.com/item?id=1"), linkKey("https://news.ycombinator.com/item?id=2"));
  assert.equal(linkKey("https://x.org/a."), "x.org/a");
});

test("a type turns it on with seen: true", () => {
  const t = parseType("/x/news.md", "---\ndescription: d\nmodels: [a/b]\nseen: true\n---\nhi");
  assert.ok(typeof t === "object" && t.seen);
  const u = parseType("/x/news.md", "---\ndescription: d\nmodels: [a/b]\n---\nhi");
  assert.ok(typeof u === "object" && !u.seen);
});
