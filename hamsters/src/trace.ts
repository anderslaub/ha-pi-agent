/**
 * The trace of a job, from the moment it is sent until it ends: `started`, a `step` for everything that happens in
 * between (its task and prompt, each model answer with its timing and tokens, each tool call with its arguments,
 * result and time, notes, a model that failed), and `done`. Every event carries the job id, so they can be put
 * together again. Listeners (the bridge) get them through `onEvent`; texts are cut to a size fit for logs.
 */
import type { Job } from "./jobs.ts";
import type { JobRecord } from "./runner.ts";

/** What a step can be */
export type StepKind = "task" | "assistant" | "tool" | "note" | "model_failed" | "images" | "squash";

export interface Step {
  kind: StepKind;
  /** model answer: what it wrote and thought, the tools it called, how long it took, tokens and cost */
  text?: string;
  thinking?: string;
  tool_calls?: { name: string; args: string }[];
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cost?: number;
  stop?: string;
  error?: string;
  /** the task: the system prompt it got */
  system?: string;
  /** tool: its name, arguments, result, whether it failed */
  name?: string;
  args?: string;
  result?: string;
  failed?: boolean;
  /** how long it took */
  ms?: number;
  /** images: the files */
  files?: string[];
}

export interface StartedEvent {
  phase: "started";
  job_id: string;
  type: string;
  task: string;
  model: string;
  /** the models it may use, in order */
  models: string[];
  tools: string[];
  /** how long it waited for a free place */
  waited_ms: number;
  /** the same, by the trace contract's name */
  queued_ms: number;
  origin_session_id?: string;
  at: number;
  /** the trace contract's `agent.job` fields */
  record: JobRecord;
}

export interface StepEvent extends Step {
  phase: "step";
  job_id: string;
  type: string;
  /** its number in this job (1, 2, ...) */
  n: number;
  /** ms since the job started (or was sent, before that) */
  t_ms: number;
  at: number;
}

export interface DoneEvent {
  phase: "done";
  job_id: string;
  type: string;
  status: Job["status"];
  model?: string;
  /** from sent to finished, and the part it ran */
  total_ms: number;
  run_ms?: number;
  queued_ms: number;
  turns?: number;
  steps: number;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  result?: string;
  error?: string;
  files?: string[];
  /** its whole session (pi's JSONL) */
  session_file?: string;
  origin_session_id?: string;
  at: number;
  /** the trace contract's `agent.job` fields (`reported` is false here: the end is handed over after this) */
  record: JobRecord;
}

export type HamsterEvent = StartedEvent | StepEvent | DoneEvent;
export type EventListener = (ev: HamsterEvent) => void;

/** Sizes texts are cut to */
export const CLIP = { text: 4000, args: 2000, result: 4000, system: 8000, task: 4000 } as const;

export function clip(s: string | undefined, n: number): string | undefined {
  if (s === undefined) return undefined;
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s;
}

function json(v: unknown): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

/** A step for a model's answer (pi's assistant message), with how long it took */
export function assistantStep(m: any, ms?: number): Step {
  const content: any[] = Array.isArray(m?.content) ? m.content : [];
  const text = content.filter((c) => c?.type === "text").map((c) => c.text ?? "").join("").trim();
  const thinking = content.filter((c) => c?.type === "thinking").map((c) => c.thinking ?? "").join("").trim();
  const calls = content
    .filter((c) => c?.type === "toolCall")
    .map((c) => ({ name: String(c.name), args: clip(json(c.arguments), CLIP.args)! }));
  const u = m?.usage ?? {};
  return {
    kind: "assistant",
    ...(text ? { text: clip(text, CLIP.text) } : {}),
    ...(thinking ? { thinking: clip(thinking, CLIP.text) } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
    model: m?.provider && m?.model ? `${m.provider}/${m.model}` : m?.model,
    tokens_in: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
    tokens_out: u.output ?? 0,
    cost: u.cost?.total ?? 0,
    stop: m?.stopReason,
    ...(m?.errorMessage ? { error: m.errorMessage } : {}),
    ...(ms !== undefined ? { ms } : {}),
  };
}

/** A tool's result as text (pi's tool result: content parts) */
export function resultText(result: any): string {
  const content: any[] = Array.isArray(result?.content) ? result.content : [];
  if (!content.length) return json(result);
  return content.map((c) => (c?.type === "text" ? c.text ?? "" : `[${c?.type ?? "?"}]`)).join("\n");
}

export function toolStep(name: string, args: unknown, result: unknown, failed: boolean, ms?: number): Step {
  return {
    kind: "tool",
    name,
    args: clip(json(args), CLIP.args),
    result: clip(resultText(result), CLIP.result),
    failed,
    ...(ms !== undefined ? { ms } : {}),
  };
}

/** Tokens and cost of a job so far, from its steps */
export class Tally {
  steps = 0;
  tokens_in = 0;
  tokens_out = 0;
  cost = 0;

  add(s: Step): void {
    this.steps++;
    this.tokens_in += s.tokens_in ?? 0;
    this.tokens_out += s.tokens_out ?? 0;
    this.cost += s.cost ?? 0;
  }
}
