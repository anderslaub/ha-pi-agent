import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexLine, loadTypes, parseType, renderReport, systemPrompt, typeIndex, unknownFields } from "../src/types.ts";

const NEWS = `---
description: Finds current news.
models: [ollama-cloud/gpt-oss:120b, llama.cpp/qwen]
tools: [ollama_web_search, ollama_web_fetch]
max_turns: 12
concurrency: 1
result: |
  At most 8 headlines.
---
You are a news researcher.
`;

test("a type file: frontmatter and prompt, defaults for what is left out", () => {
  const t = parseType("/x/news.md", NEWS);
  assert.equal(typeof t, "object");
  if (typeof t === "string") return;
  assert.equal(t.name, "news");
  assert.deepEqual(t.models, ["ollama-cloud/gpt-oss:120b", "llama.cpp/qwen"]);
  assert.deepEqual(t.tools, ["ollama_web_search", "ollama_web_fetch"]);
  assert.equal(t.maxTurns, 12);
  assert.equal(t.concurrency, 1);
  assert.equal(t.timeoutMinutes, 10);
  assert.match(t.result, /8 headlines/);
  const prompt = systemPrompt(t, "Monday");
  assert.match(prompt, /^You are a news researcher\./);
  assert.match(prompt, /Its form:\nAt most 8 headlines/);
});

test("unusable type files are reported, not thrown", () => {
  assert.match(String(parseType("/x/Bad Name.md", NEWS)), /name must be/);
  assert.match(String(parseType("/x/ok.md", NEWS.replace("---\n", "---\nname: Not OK\n"))), /name must be/);
  assert.match(String(parseType("/x/a.md", "---\nmodels: [x/y]\n---\nhi")), /description/);
  assert.match(String(parseType("/x/a.md", "---\ndescription: d\n---\nhi")), /models/);
  assert.match(String(parseType("/x/a.md", "---\ndescription: d\nmodels: x/y\n---\n")), /prompt/);
});

test("types from several folders: the later one wins on a name", () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), "ham-a-"));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), "ham-b-"));
  fs.writeFileSync(path.join(a, "news.md"), NEWS);
  fs.writeFileSync(path.join(a, "broken.md"), "no frontmatter");
  fs.writeFileSync(path.join(b, "news.md"), NEWS.replace("Finds current news.", "Project news."));
  const { types, errors } = loadTypes([a, b, "/does/not/exist"]);
  assert.equal(types.get("news")?.description, "Project news.");
  assert.equal(errors.length, 1);
});

test("the name comes from the frontmatter, else the file; examples are never loaded", () => {
  const t = parseType("/x/whatever.md", NEWS.replace("---\n", "---\nname: Headlines\n"));
  assert.equal(typeof t === "object" && t.name, "headlines");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-ex-"));
  fs.writeFileSync(path.join(dir, "news.example.md"), NEWS);
  fs.writeFileSync(path.join(dir, "real.md"), NEWS);
  assert.deepEqual([...loadTypes([dir]).types.keys()], ["real"]);
});

test("a report: placeholders filled, lines with nothing to show left out, the default without one", () => {
  const v = { name: "nerd", id: "ab12", status: "done", task: "Why is the sky blue?", result: "Rayleigh.", error: "", files: "" };
  assert.equal(renderReport("[{name} {id}]\nTLDR:\n{result}\nReport: {files}", v), "[nerd ab12]\nTLDR:\nRayleigh.");
  // result only by default: no task, no instructions
  assert.equal(renderReport("", { ...v, files: "hamster-work/x/report.md" }), "[Hamster nerd, job ab12: done]\nRayleigh.\nFiles: hamster-work/x/report.md");
  assert.equal(renderReport("", v), "[Hamster nerd, job ab12: done]\nRayleigh.");
  const t = parseType("/x/news.md", NEWS.replace("result: |", "report: |\n  Back: {result}\nresult: |"));
  assert.equal(typeof t === "object" && t.report, "Back: {result}");
});

test("the system prompt names the hamster's folder", () => {
  const t = parseType("/x/news.md", NEWS);
  if (typeof t === "string") throw new Error(t);
  assert.match(systemPrompt(t, "Monday", "/w/hamster-work/j"), /Your folder is \/w\/hamster-work\/j/);
  assert.doesNotMatch(systemPrompt(t, "Monday"), /Your folder/);
});

test("#20: a placeholder that is never filled ({room}) never reaches the chat", () => {
  const v = { name: "lights", id: "d80794ea", status: "done", task: "living room on", result: "The living room lights are on.", error: "", files: "" };
  assert.equal(renderReport("[Lights - {room} (job {id})]\n{result}", v), "[Lights (job d80794ea)]\nThe living room lights are on.");
  assert.equal(renderReport("[{room} - Lights, job {id}]\nIn {room}: {result}\nRoom: {room}", v), "[Lights, job d80794ea]\nIn: The living room lights are on.");
  for (const t of ["{room}", "Say it {unknown}.", "[{a} {b}]\n{result}"]) assert.doesNotMatch(renderReport(t, v), /[{}]/);
  assert.deepEqual(unknownFields("[{name} - {room}] {result} {room} {x}"), ["room", "x"]);
});

test("#20: a type whose report uses an unknown placeholder loads, with a warning that says what to do", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-rep-"));
  fs.writeFileSync(path.join(dir, "lights.md"), NEWS.replace("result: |", "report: \"[Lights - {room} (job {id})] {result}\"\nresult: |"));
  const { types, errors } = loadTypes([dir]);
  assert.ok(types.has("lights"));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /\{room\}, which is never filled/);
});

test("the type index: one short line per type, from index: or the description's first sentence", () => {
  const a = parseType("/x/news.md", NEWS);
  const b = parseType("/x/lights.md", NEWS.replace("---\n", "---\nname: lights\nindex: switch lights by room or name\n"));
  if (typeof a === "string" || typeof b === "string") throw new Error("parse");
  assert.equal(a.index, "Finds current news");
  assert.equal(typeIndex([b, a]), "- lights: switch lights by room or name\n- news: Finds current news");
  assert.ok(indexLine("word ".repeat(60)).length <= 90);
  assert.equal(indexLine("Short. More text."), "Short");
});
