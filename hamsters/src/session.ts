/**
 * A job run as a pi session of its own: its type's prompt, model and tools, nothing of the user's extensions
 * (except pi's MCP servers when the type names "mcp"). A type whose model is an image model has no session: the
 * image model makes the images straight away.
 */
import fs from "node:fs";
import path from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { findImageModel, makeImages, registerImageProviders, saveImages } from "./images.ts";
import type { ImageModels } from "./images.ts";
import type { Execute } from "./runner.ts";
import { systemPrompt, taskPrompt } from "./types.ts";
import type { HamsterType } from "./types.ts";
import { assistantStep, CLIP, clip, toolStep } from "./trace.ts";

let runtime: Promise<ModelRuntime> | undefined;
let builtins: Promise<InlineExtension[]> | undefined;
/** pi's built-in extensions a hamster gets: the providers (llama.cpp); MCP (with codemode and tool search) only
 *  when its type names "mcp" */
const PROVIDERS = new Set(["llama.cpp"]);
const MCP = new Set(["mcp", "codemode", "tool-search"]);
/** the tool name that stands for pi's MCP servers */
export const MCP_TOOL = "mcp";

function builtInExtensions(): Promise<InlineExtension[]> {
  builtins ??= (async () => {
    try {
      const url = new URL("./extensions/index.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
      const mod = (await import(url.href)) as { builtInExtensions?: InlineExtension[] };
      return mod.builtInExtensions ?? [];
    } catch {
      return [];
    }
  })();
  return builtins;
}

/** The hamsters' model runtime (pi's models.json and credentials), with the image providers of models.json */
export function hamsterRuntime(): Promise<ModelRuntime> {
  runtime ??= ModelRuntime.create().then((rt) => {
    registerImageProviders(rt, path.join(getAgentDir(), "models.json"), (e) => console.error(`[hamsters] ${e}`));
    return rt;
  });
  return runtime;
}

/** What a tool made for one job gets */
export interface ToolContext {
  type: HamsterType;
  /** the job's folder */
  folder: string;
  models: ImageModels;
}

/** A tool hamster types can name: as it is, or made for each job */
export type HamsterTool = ToolDefinition<any, any> | ((c: ToolContext) => ToolDefinition<any, any>);

function nowText(): string {
  return new Date().toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
}

function lastText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    const text = m.content
      .filter((c: { type?: string }) => c?.type === "text")
      .map((c: { text?: string }) => c.text ?? "")
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
}

/** Ends a session: its extensions hear session_shutdown first (MCP closes its connections), then it is disposed */
export async function closeSession(session: { extensionRunner?: any; dispose(): void }): Promise<void> {
  try {
    const runner = session.extensionRunner;
    if (runner?.hasHandlers?.("session_shutdown")) {
      await Promise.race([
        runner.emit({ type: "session_shutdown", reason: "quit" }),
        new Promise((r) => setTimeout(r, 5000).unref()),
      ]);
    }
  } catch {
    // shutting down anyway
  }
  try {
    session.dispose();
  } catch {
    // already gone
  }
}

/** Where a job's files go: <cwd>/hamster-work/<date>-<type>-<id> */
export const WORK_DIR = "hamster-work";

export function jobFolder(cwd: string, job: { id: string; type: string; created: number }): string {
  const day = new Date(job.created).toISOString().slice(0, 10);
  return path.join(cwd, WORK_DIR, `${day}-${job.type}-${job.id}`);
}

/** The files in a folder (at most 50), relative to `base`; the folder is removed when it is empty */
export function collectFiles(folder: string, base: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= 50) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile()) out.push(path.relative(base, p));
    }
  };
  walk(folder);
  if (!out.length) fs.rmSync(folder, { recursive: true, force: true });
  return out;
}

/** The task as the hamster gets it, with notes added before it started */
export function taskText(job: { task: string; notes?: string[] }): string {
  return job.notes?.length ? `${job.task}\n\nAdded since:\n${job.notes.map((n) => `- ${n}`).join("\n")}` : job.task;
}

/** The Execute that runs jobs with pi. `tools`: the tools hamster types may name besides pi's built-in ones */
export function piExecute(tools: Map<string, HamsterTool>, defaultCwd: string): Execute {
  return async ({ job, type, model, signal, onSteer, trace }) => {
    const agentDir = getAgentDir();
    const base = job.origin.cwd ?? defaultCwd;
    job.folder ??= jobFolder(base, job);
    fs.mkdirSync(job.folder, { recursive: true });
    const cwd = job.folder;
    const modelRuntime = await hamsterRuntime();

    // an image model: no session, the images straight away
    if (findImageModel(modelRuntime, model)) {
      const prompt = taskPrompt(type, taskText(job));
      trace?.({ kind: "task", model, text: clip(prompt, CLIP.task) });
      const t0 = Date.now();
      try {
        const made = await makeImages(modelRuntime, [model], prompt, { signal });
        const saved = saveImages(cwd, type.name, made.images);
        trace?.({ kind: "images", model: made.model, files: saved, ms: Date.now() - t0, ...(made.text ? { text: clip(made.text, CLIP.text) } : {}) });
        const text = [`Made ${saved.length === 1 ? "an image" : `${saved.length} images`}: ${saved.join(", ")}`, made.text]
          .filter(Boolean)
          .join("\n");
        return { text, turns: 1, files: collectFiles(cwd, base) };
      } catch (err) {
        collectFiles(cwd, base);
        throw Object.assign(err as Error, { turns: 0 });
      }
    }

    let system: string | undefined;
    const keep = type.tools.includes(MCP_TOOL) ? new Set([...PROVIDERS, ...MCP]) : PROVIDERS;
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime,
      resourceLoaderOptions: {
        extensionFactories: (await builtInExtensions()).filter((e) => keep.has(e.name ?? "")),
        extensionsOverride: (base) => ({
          ...base,
          extensions: base.extensions.filter((e) => e.path.startsWith("builtin:") && keep.has(e.path.slice(8))),
        }),
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => (system ??= systemPrompt(type, nowText(), cwd)),
      },
    });
    const r = resolveCliModel({ cliModel: model, modelRuntime });
    if (!r.model) throw new Error(r.error ?? "model not found");
    const context: ToolContext = { type, folder: cwd, models: modelRuntime };
    const custom = type.tools
      .map((n) => tools.get(n))
      .filter((t): t is HamsterTool => !!t)
      .map((t) => (typeof t === "function" ? t(context) : t));
    // MCP servers are reached through codemode (any exposure) and tool_search (deferred tools)
    const builtinTools = type.tools.flatMap((n) => (n === MCP_TOOL ? ["codemode", "tool_search"] : tools.has(n) ? [] : [n]));
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.create(base, path.join(agentDir, "hamster-sessions")),
      model: r.model,
      ...(type.thinking || r.thinkingLevel ? { thinkingLevel: (type.thinking ?? r.thinkingLevel) as never } : {}),
      // only its own tools; an empty list means none
      tools: [...builtinTools, ...custom.map((t) => t.name)],
      customTools: custom,
    });
    await session.bindExtensions({ mode: "print", onError: () => undefined });
    let turns = 0;
    let cutOff = false;
    let answerStart = Date.now();
    const toolStarts = new Map<string, { t: number; args: unknown }>();
    const unsubscribe = session.subscribe((event) => {
      const ev = event as { type: string; message?: { role?: string; stopReason?: string }; [k: string]: any };
      if (trace) {
        if (ev.type === "message_start" && ev.message?.role === "assistant") answerStart = Date.now();
        else if (ev.type === "message_end" && ev.message?.role === "assistant") trace(assistantStep(ev.message, Date.now() - answerStart));
        else if (ev.type === "tool_execution_start") toolStarts.set(String(ev.toolCallId), { t: Date.now(), args: ev.args });
        else if (ev.type === "tool_execution_end") {
          const start = toolStarts.get(String(ev.toolCallId));
          toolStarts.delete(String(ev.toolCallId));
          trace(toolStep(String(ev.toolName), start?.args ?? ev.args, ev.result, !!ev.isError, ev.durationMs ?? (start ? Date.now() - start.t : undefined)));
        }
      }
      // a turn that failed (no key, provider down) did nothing: the next model may still be tried
      if (ev.type !== "turn_end" || ev.message?.stopReason === "error") return;
      turns++;
      if (turns >= type.maxTurns && !cutOff) {
        cutOff = true;
        void session.abort();
      }
    });
    const stop = () => void session.abort();
    signal.addEventListener("abort", stop);
    const task = taskText(job);
    const known = job.notes?.length ?? 0;
    const steer = (note: string) =>
      session.steer(`[A note from the one who sent you] ${note}`).then(
        () => undefined,
        () => undefined,
      );
    trace?.({ kind: "task", model, text: clip(task, CLIP.task), system: clip(session.systemPrompt ?? system, CLIP.system) });
    try {
      const running = session.prompt(task, { expandPromptTemplates: false });
      onSteer?.(steer);
      // notes that came after the task was written
      for (const note of job.notes?.slice(known) ?? []) await steer(note);
      await running;
      await session.waitForIdle();
      const last = session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      const text = lastText(session.messages);
      if (!cutOff && last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
        if (!(last.stopReason === "aborted" && signal.aborted)) {
          throw Object.assign(new Error(last.errorMessage || last.stopReason), { turns });
        }
      }
      return { text, turns, sessionFile: session.sessionFile, cutOff, files: collectFiles(cwd, base) };
    } catch (err) {
      if (!turns) collectFiles(cwd, base);
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { turns });
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", stop);
      await closeSession(session);
    }
  };
}
