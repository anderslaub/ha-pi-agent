/**
 * Prompts run from outside (POST /v1/prompt; Home Assistant's "Run prompt" action): an automation wakes the
 * assistant with a text or a prompt file (a heartbeat, "dream about the day", "check the hamsters", "the owner is
 * home"). Each run is a new conversation; what the assistant answers is published as a notice of kind `prompt`,
 * for the person it was run for, or for nobody in particular (started by itself: the owner gets it). It can answer
 * [quiet] to say nothing.
 *
 * `data` passes values along (who came home, which sensor, a date): each fills its {name} placeholder in the
 * prompt; values with no placeholder are listed under the prompt.
 */
import fs from "node:fs";
import path from "node:path";

export const QUIET = "[quiet]";

/** The assistant chose to say nothing */
export function saysNothing(speech: string): boolean {
  const s = speech.trim().toLowerCase();
  return !s || s === QUIET || s.replace(/[^a-z[\]]/g, "") === QUIET;
}

export interface RunPromptRequest {
  /** the prompt itself, or */
  text?: string;
  /** a prompt file in the assistant's working folder (or its prompts/ folder); ".md" may be left out */
  file?: string;
  /** don't run while a conversation is going on (a turn running, or a request in the last minute) */
  only_if_idle?: boolean;
  /** who it runs for (a person's name); none: the assistant started it itself */
  person?: string;
  /** a short name for it ("Heartbeat"): the conversation's and the notification's title */
  title?: string;
  language?: string;
  /** values for the prompt: {name} placeholders, the rest listed under it */
  data?: Record<string, unknown>;
}

const DATA_KEY = /^[A-Za-z_][\w.-]{0,39}$/;
const MAX_DATA = 30;
const MAX_VALUE = 2000;

/** The prompt with the data in: {name} placeholders filled, values without one listed under "Details:" */
export function withData(text: string, data: unknown): string {
  if (data === undefined || data === null) return text;
  if (typeof data !== "object" || Array.isArray(data)) throw new Error("data must be a mapping of names to values");
  const entries = Object.entries(data as Record<string, unknown>);
  if (entries.length > MAX_DATA) throw new Error(`data has more than ${MAX_DATA} values`);
  const rest: string[] = [];
  let out = text;
  for (const [k, v] of entries) {
    if (!DATA_KEY.test(k)) throw new Error(`"${k}": data names are letters, digits, _ . - (at most 40)`);
    const value = (typeof v === "string" ? v : JSON.stringify(v) ?? "").slice(0, MAX_VALUE);
    const placeholder = `{${k}}`;
    if (out.includes(placeholder)) out = out.split(placeholder).join(value);
    else rest.push(`- ${k}: ${value}`);
  }
  return rest.length ? `${out}\n\nDetails:\n${rest.join("\n")}` : out;
}

/** Longest prompt text accepted */
export const MAX_PROMPT = 20_000;

/** The prompt file's text: a relative path inside `cwd` (or `cwd`/prompts), with or without ".md" */
export function readPromptFile(cwd: string, name: string): string {
  const clean = name.trim();
  if (!clean || path.isAbsolute(clean) || clean.split(/[\\/]/).includes("..")) {
    throw new Error(`"${name}": give a file in the assistant's folder, like HEARTBEAT.md or prompts/dreaming.md`);
  }
  const root = path.resolve(cwd);
  const tries = [clean, `${clean}.md`, path.join("prompts", clean), path.join("prompts", `${clean}.md`)];
  for (const t of tries) {
    const f = path.resolve(root, t);
    if (!f.startsWith(root + path.sep)) continue;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      const text = fs.readFileSync(f, "utf8").trim();
      if (!text) throw new Error(`${t} is empty`);
      return text.slice(0, MAX_PROMPT);
    }
  }
  throw new Error(`no prompt file "${clean}" in the assistant's folder (or its prompts/ folder)`);
}

/** The request's prompt text (from the text or the file, with its data); an error says what is wrong */
export function promptText(cwd: string, req: RunPromptRequest): string {
  const text = typeof req.text === "string" ? req.text.trim() : "";
  const file = typeof req.file === "string" ? req.file.trim() : "";
  if (text && file) throw new Error("give a text or a file, not both");
  if (file) return withData(readPromptFile(cwd, file), req.data);
  if (!text) throw new Error("a text or a file is required");
  return withData(text.slice(0, MAX_PROMPT), req.data);
}

/** What the assistant gets: who it is for, that nobody is waiting, and the way to stay quiet */
export function wrapPrompt(text: string, opts: { person?: string; title?: string }): string {
  const name = opts.title?.trim() || "A prompt";
  const who = opts.person?.trim();
  const head = who
    ? `[${name}: run for ${who} by an automation; ${who} didn't type this and isn't waiting at a screen]`
    : `[${name}: started by yourself; nobody asked and nobody is waiting]`;
  const after = who
    ? `If there is nothing worth telling ${who} now, answer exactly ${QUIET} and nothing else. Anything else you ` +
      `answer reaches ${who} (spoken where they are, or as a notification), so write it as a short message to them.`
    : `If there is nothing worth telling anyone now, answer exactly ${QUIET} and nothing else. Anything else you ` +
      "answer is sent to the household's owner as a notification, so write it as a short message to them.";
  return `${head}\n${text}\n\n${after}`;
}
