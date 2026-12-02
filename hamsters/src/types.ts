/**
 * Hamster types: Markdown files with frontmatter, one per type, in ~/.pi/agent/hamsters/ and <cwd>/.pi/hamsters/
 * (the project's win on a name clash). The body is the hamster's whole system prompt; `result` is the form its
 * final answer must have, appended to it; `report` is the message the assistant gets when the job ends.
 * Files ending in .example.md are examples, never loaded.
 */
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export interface HamsterType {
  name: string;
  /** what it does and when to send it: the assistant chooses by this */
  description: string;
  /** one short line for the type index in the assistant's prompt (default: the description's first sentence) */
  index: string;
  /** "provider/model" specs, tried in this order: chat models (an LLM with tools), or image models (the hamster
   *  is the image model: its task and prompt are the image's description) */
  models: string[];
  /** image models for its make_image tool, tried in this order */
  imageModels: string[];
  thinking?: string;
  /** its tools: the package's own (ollama_web_search, make_image, ...), pi's built-in ones by name (read, bash, ...),
   *  and "mcp": the MCP servers of pi's mcp.json (reached through codemode and tool_search) */
  tools: string[];
  maxTurns: number;
  timeoutMinutes: number;
  concurrency: number;
  /** the form of its final answer */
  result: string;
  /** the message the assistant gets when a job ends (placeholders: see REPORT_FIELDS); empty: the default */
  report: string;
  /** mark items of its result whose link was in earlier results ("seen N times before": seen.ts) */
  seen: boolean;
  prompt: string;
  file: string;
}

export interface TypesResult {
  types: Map<string, HamsterType>;
  errors: string[];
}

export const DEFAULTS = { maxTurns: 20, timeoutMinutes: 10, concurrency: 2 };
export const EXAMPLE_SUFFIX = ".example.md";
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;

function list(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  return [];
}

function positive(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** One type from its file's text; an error message instead when it can't be used */
export function parseType(file: string, text: string): HamsterType | string {
  let fm: Record<string, unknown>;
  let body: string;
  try {
    ({ frontmatter: fm, body } = parseFrontmatter(text));
  } catch (err) {
    return `${file}: the frontmatter can't be read (${(err as Error).message})`;
  }
  const name = String(fm.name ?? path.basename(file, ".md")).trim().toLowerCase();
  if (!NAME.test(name)) return `${file}: the name must be a short lowercase word (a-z, 0-9, - and _)`;
  const description = String(fm.description ?? "").trim();
  const models = list(fm.models ?? fm.model);
  if (!description) return `${file}: "description" is missing`;
  if (!models.length) return `${file}: "models" is missing (one or more "provider/model")`;
  if (!body.trim()) return `${file}: the prompt (the text after the frontmatter) is empty`;
  return {
    name,
    description,
    index: indexLine(String(fm.index ?? "").trim() || description),
    models,
    imageModels: list(fm.image_models),
    thinking: fm.thinking ? String(fm.thinking) : undefined,
    tools: list(fm.tools),
    maxTurns: Math.round(positive(fm.max_turns, DEFAULTS.maxTurns)),
    timeoutMinutes: positive(fm.timeout_minutes, DEFAULTS.timeoutMinutes),
    concurrency: Math.round(positive(fm.concurrency, DEFAULTS.concurrency)),
    result: String(fm.result ?? "").trim(),
    report: String(fm.report ?? "").trim(),
    seen: fm.seen === true || String(fm.seen).toLowerCase() === "true",
    prompt: body.trim(),
    file,
  };
}

/** All types from these folders (later folders win on a name); unusable files are reported, not thrown */
export function loadTypes(dirs: string[]): TypesResult {
  const types = new Map<string, HamsterType>();
  const errors: string[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.endsWith(EXAMPLE_SUFFIX)).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (err) {
        errors.push(`${file}: ${(err as Error).message}`);
        continue;
      }
      const t = parseType(file, text);
      if (typeof t === "string") errors.push(t);
      else {
        types.set(t.name, t);
        const unknown = unknownFields(t.report);
        if (unknown.length) {
          errors.push(
            `${file}: the report uses ${unknown.map((u) => `{${u}}`).join(", ")}, which is never filled in (it is left ` +
              `out): only ${REPORT_FIELDS.map((f) => `{${f}}`).join(" ")} are. Put such details in the result instead.`,
          );
        }
      }
    }
  }
  return { types, errors };
}

/** The hamster's system prompt: its own, its folder, the form of its result, and how its work ends */
export function systemPrompt(t: HamsterType, now: string, folder?: string): string {
  return [
    t.prompt,
    "",
    `It is now ${now}. You work alone in the background: nobody reads along and nobody answers questions, so ` +
      "decide for yourself and finish the job with the tools you have. The one who sent you may add a note while " +
      "you work: take it into account.",
    ...(folder
      ? [`Your folder is ${folder} (your working directory): files you make go there. Name them in your result by their path.`]
      : []),
    "Your final message is your result, handed to the assistant who sent you, and nothing else" +
      (t.result ? `. Its form:\n${t.result}` : ": short, plain text."),
  ].join("\n");
}

/** What a report may use: {name} {id} {status} {task} {result} {error} {files} */
export const REPORT_FIELDS = ["name", "id", "status", "task", "result", "error", "files"] as const;
export type ReportValues = Record<(typeof REPORT_FIELDS)[number], string>;

/** Result only: the chat gets the job's header and its result, nothing it already knows (the task) */
export const DEFAULT_REPORT = "[Hamster {name}, job {id}: done]\n{result}\nFiles: {files}";

const PLACEHOLDER = /\{(\w+)\}/g;

/** Placeholders in a report that are never filled ({room}, ...) */
export function unknownFields(template: string): string[] {
  const out = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER)) if (!(REPORT_FIELDS as readonly string[]).includes(m[1])) out.add(m[1]);
  return [...out];
}

/** A line with a placeholder taken out: no double spaces, no dangling separator before a bracket or the end */
function tidy(line: string): string {
  return line
    .replace(/[ \t]{2,}/g, " ")
    .replace(/([(\[])\s*[-–—:,]?\s*/g, "$1")
    .replace(/\s*[-–—:,]\s*(?=[)\]]|$)/g, "")
    .replace(/\s+[-–—]\s+(?=[(\[])/g, " ")
    .replace(/\s+([)\],.:;])/g, "$1")
    .replace(/\(\)|\[\]/g, "")
    .trim();
}

/**
 * The report with the job's values in place. A line whose placeholders are all empty is left out; a placeholder
 * that is never filled ({room}: not a report field) counts as empty and is taken out, so no braces reach the chat.
 */
export function renderReport(template: string, v: ReportValues): string {
  const lines: string[] = [];
  for (const line of (template || DEFAULT_REPORT).split("\n")) {
    let used = 0;
    let filled = 0;
    let dropped = false;
    const out = line.replace(PLACEHOLDER, (_m, k: string) => {
      used++;
      if (!(REPORT_FIELDS as readonly string[]).includes(k)) {
        dropped = true;
        return "";
      }
      const val = v[k as keyof ReportValues];
      if (val) filled++;
      return val;
    });
    if (used && !filled) continue;
    lines.push(dropped ? tidy(out) : out);
  }
  return lines.join("\n").trim();
}

/** One short line: the text's first sentence, at most 90 characters */
export function indexLine(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  const first = one.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? one;
  const line = first.replace(/[.!?]$/, "");
  return line.length > 90 ? `${line.slice(0, 89).replace(/\s+\S*$/, "")}…` : line;
}

/**
 * The type index for the assistant's prompt: one line per type, so it picks a type without reading any file.
 * Empty when there are none.
 */
export function typeIndex(types: Iterable<HamsterType>): string {
  return [...types].map((t) => `- ${t.name}: ${t.index}`).join("\n");
}

/** What an image model gets (a type whose model is an image model): its prompt with {task} in place, or the task
 *  followed by its prompt (the style) */
export function taskPrompt(t: HamsterType, task: string): string {
  return t.prompt.includes("{task}") ? t.prompt.replaceAll("{task}", task) : `${task}\n\n${t.prompt}`;
}
