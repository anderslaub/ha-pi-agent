/**
 * The hamsters' trace (the pi-hamsters package's onEvent: started, steps, done) in the bridge: one log line each,
 * with times, and an event on /v1/events (`t: "hamster"`) with the conversation that sent it. `started` and `done`
 * are kept for clients that reconnect; steps (the whole transcript) only go to clients that ask for them
 * (`/v1/events?detail=1`) and are not kept.
 */

/** A hamster event as the package sends it (see hamsters/src/trace.ts) */
export interface HamsterTraceEvent {
  phase: "started" | "step" | "done";
  job_id: string;
  type: string;
  [k: string]: unknown;
}

const s = (ms: unknown) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)}s` : "?");
const short = (t: unknown, n = 120) => {
  const one = String(t ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};
const tokens = (i: unknown, o: unknown) => (i || o ? `, ${i ?? 0}→${o ?? 0} tokens` : "");
const cost = (c: unknown) => (typeof c === "number" && c > 0 ? `, $${c.toFixed(4)}` : "");

/** One line for the log: "hamster news#ab12cd34 +3.2s tool ollama_web_search 0.8s: {...}" */
export function hamsterLogLine(ev: HamsterTraceEvent, from?: string): string {
  const head = `hamster ${ev.type}#${ev.job_id}`;
  if (ev.phase === "started") {
    return `${head} started: model ${ev.model}, waited ${s(ev.waited_ms)}${from ? `, sent from ${from}` : ""}: "${short(ev.task)}"`;
  }
  if (ev.phase === "done") {
    const what = ev.status === "done" ? `: "${short(ev.result)}"` : `: ${short(ev.error)}`;
    const files = Array.isArray(ev.files) && ev.files.length ? `, ${ev.files.length} file(s)` : "";
    return (
      `${head} ${ev.status} after ${s(ev.total_ms)} (ran ${s(ev.run_ms)}), ${ev.turns ?? 0} turn(s), ${ev.steps} step(s)` +
      `${tokens(ev.tokens_in, ev.tokens_out)}${cost(ev.cost)}${ev.model ? `, model ${ev.model}` : ""}${files}${what}`
    );
  }
  const at = `${head} +${s(ev.t_ms)}`;
  switch (ev.kind) {
    case "task":
      return `${at} task for ${ev.model}${ev.system ? ` (system prompt ${String(ev.system).length} chars)` : ""}: "${short(ev.text)}"`;
    case "assistant": {
      const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls.map((c: any) => c.name).join(", ") : "";
      const said = ev.text ? `: "${short(ev.text)}"` : "";
      return (
        `${at} model ${ev.model ?? ""} ${s(ev.ms)}${tokens(ev.tokens_in, ev.tokens_out)}${cost(ev.cost)}` +
        `${ev.stop && ev.stop !== "stop" && ev.stop !== "toolUse" ? ` [${ev.stop}${ev.error ? `: ${short(ev.error, 200)}` : ""}]` : ""}` +
        `${calls ? `, calls ${calls}` : ""}${said}`
      );
    }
    case "tool":
      return `${at} tool ${ev.name} ${s(ev.ms)}${ev.failed ? " FAILED" : ""}: ${short(ev.args, 160)} -> "${short(ev.result, 80)}"`;
    case "note":
      return `${at} note: "${short(ev.text)}"`;
    case "squash":
      return `${at} squashed`;
    case "model_failed":
      return `${at} model ${ev.model} failed: ${short(ev.error, 200)}`;
    case "images":
      return `${at} images by ${ev.model} in ${s(ev.ms)}: ${Array.isArray(ev.files) ? ev.files.join(", ") : ""}`;
    default:
      return `${at} ${String(ev.kind)}`;
  }
}

/** Steps are the transcript: only for clients that ask, never kept */
export function isDetail(ev: HamsterTraceEvent): boolean {
  return ev.phase === "step";
}
