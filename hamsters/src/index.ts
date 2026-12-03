/**
 * pi-hamsters: the assistant hands jobs to hamsters, helpers that work in the background with their own model,
 * tools and prompt, and hand back a short result (see ../README.md).
 *
 * Tools: hamster_send, hamster_check, hamster_steer, hamster_squash, and hamster_supplies for making new types
 * (skills/hamsters and skills/hamster-breeding tell the assistant how to use them). Other extensions (the va-bridge) listen for finished jobs
 * through globalThis[Symbol.for("pi-hamsters")].onFinished(...); without a listener, the session that sent the
 * job gets the result as a message, which starts a turn.
 */
import fs from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { JobStore } from "./jobs.ts";
import { imageTool, registerImageProviders } from "./images.ts";
import { describeJob, Runner, shared } from "./runner.ts";
import { hamsterRuntime, MCP_TOOL, piExecute } from "./session.ts";
import type { HamsterTool } from "./session.ts";
import { loadTypes, typeIndex } from "./types.ts";
import { hassTools, MCP_FILE } from "./hass.ts";
import { homeTools } from "./hamcp.ts";
import { markSeen } from "./seen.ts";
import { WEB_TOOLS } from "./web.ts";

export type { HamstersApi, FinishedListener, JobRecord, RunnerTuning } from "./runner.ts";
export type { Job } from "./jobs.ts";
export type { HamsterEvent, StartedEvent, StepEvent, DoneEvent, Step } from "./trace.ts";

const HASS = hassTools(MCP_FILE(getAgentDir()));
// Home Assistant through its MCP server, with the areas and entities kept in a file for a day
const HOME = homeTools(MCP_FILE(getAgentDir()), path.join(getAgentDir(), "hamster-cache", "home-index.json"));

/** Tools hamster types can name besides pi's built-in ones (read, bash, ...) and "mcp" */
const HAMSTER_TOOLS = new Map<string, HamsterTool>([
  ...WEB_TOOLS.map((t) => [t.name, t] as [string, HamsterTool]),
  ["make_image", (c) => imageTool(c.models, c.type.imageModels, c.folder) as never],
  [HASS.entities.name, HASS.entities],
  ["ha_call", () => HASS.call()],
  [HOME.index.name, HOME.index],
  ["home_control", () => HOME.control()],
  [HOME.read.name, HOME.read],
]);
const TOOL_NOTES: Record<string, string> = {
  ollama_web_search: "search the web (needs OLLAMA_API_KEY)",
  ollama_web_fetch: "read a web page (needs OLLAMA_API_KEY)",
  make_image: "make images with the type's image_models, saved in its folder",
  ha_entities: "find Home Assistant entities by name, id or area, with their state (HA_URL + HA_TOKEN, or HA's MCP server in mcp.json)",
  ha_call: "one Home Assistant service call on entities (the same call twice in a job is refused)",
  home_index: "the home's areas with their lights, switches and sensors, kept for a day (Home Assistant's MCP server)",
  home_control: "one Home Assistant service call through its MCP server; names unreachable entities",
  home_read: "the state of sensors or other entities through Home Assistant's MCP server",
  read: "read files",
  write: "write files",
  edit: "edit files",
  bash: "run shell commands",
  grep: "search file contents",
  find: "find files",
  ls: "list folders",
  [MCP_TOOL]: "the MCP servers below (Home Assistant and others), through codemode and tool_search",
};

/** pi of each session that sent a job, for the result when nobody else listens */
const senders = new Map<string, ExtensionAPI>();

function typeDirs(cwd: string): string[] {
  return [path.join(getAgentDir(), "hamsters"), path.join(cwd, ".pi", "hamsters")];
}

export { describeJob };

function runner(cwd: string): Runner {
  return shared(() => {
    const r = new Runner(
      new JobStore(path.join(getAgentDir(), "hamsters-jobs.json")),
      () => loadTypes(typeDirs(cwd)),
      piExecute(HAMSTER_TOOLS, cwd),
      { tuningFile: path.join(getAgentDir(), "hamsters-tuning.json") },
    );
    r.finishResult = (type, result) =>
      type.seen ? markSeen(result, path.join(getAgentDir(), "hamster-seen", `${type.name}.json`)) : result;
    r.fallback = (job) => {
      const pi = job.origin.sessionId ? senders.get(job.origin.sessionId) : undefined;
      if (!pi) return false;
      try {
        pi.sendMessage(
          { customType: "hamster-result", content: r.describe(job), display: true },
          { triggerTurn: true, deliverAs: "followUp" },
        );
        return true;
      } catch {
        // that session is gone (replaced or reloaded): the job stays unreported for the next listener
        senders.delete(job.origin.sessionId!);
        return false;
      }
    };
    return r;
  });
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** The MCP servers in pi's mcp.json: name and what they are for */
function mcpServers(): string[] {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "mcp.json"), "utf8"));
    return Object.entries<any>(json.mcpServers ?? {})
      .filter(([, s]) => s?.enabled !== false)
      .map(([name, s]) => `${name}${s?.description ? `: ${s.description}` : ""}`);
  } catch {
    return [];
  }
}

/** What a new hamster type can use: models with credentials, tools, MCP servers, where the files go */
async function supplies(r: Runner, provider?: string): Promise<string> {
  const rt = await hamsterRuntime();
  const ref = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
  const listed = (refs: string[], max: number) => {
    const shown = refs.slice(0, max).join(", ");
    return refs.length > max ? `${shown}, ... (${refs.length - max} more; ask with a provider)` : shown || "none";
  };
  const chat = (await rt.getAvailable(provider)).map(ref);
  const images = (await rt.getAvailableOfType("image", provider)).map(ref);
  const { types, errors } = r.types();
  const dir = path.join(getAgentDir(), "hamsters");
  return [
    `Type files: ${dir}/<name>.md (examples: <name>.example.md, never loaded).`,
    `Types now: ${[...types.values()].map((t) => `${t.name} (${path.basename(t.file)})`).join(", ") || "none"}.`,
    ...(errors.length ? [`Type files with errors:\n${errors.map((e) => `- ${e}`).join("\n")}`] : []),
    `Chat models (models:): ${listed(chat, 30)}`,
    `Image models (image_models:, or models: for a hamster that is an image model): ${listed(images, 30)}`,
    `Tools (tools:):\n${Object.entries(TOOL_NOTES).map(([n, d]) => `- ${n}: ${d}`).join("\n")}`,
    `MCP servers: ${mcpServers().join("; ") || "none"}`,
  ].join("\n");
}

export default function hamsters(pi: ExtensionAPI): void {
  const r = runner(process.cwd());
  const { types, errors } = r.types();
  for (const e of errors) console.error(`[hamsters] ${e}`);
  // image models of models.json (openai-images) for the assistant too (codemode's models.generateImages)
  registerImageProviders(pi, path.join(getAgentDir(), "models.json"), (e) => console.error(`[hamsters] ${e}`));
  const list = [...types.values()].map((t) => `- ${t.name}: ${t.description}`).join("\n") || "(none yet)";
  // the short index goes into the system prompt: the assistant picks a type from it, without reading any file
  const index = typeIndex(types.values()).replace(/^- /gm, "").replace(/\n/g, "; ");

  pi.registerTool({
    name: "hamster_send",
    label: "Send a hamster",
    description:
      "Send a hamster: a helper that does a longer job in the background with its own model and tools. Returns at " +
      "once; you are told the result when it is done. The task must hold everything it needs: it can't ask. Pick " +
      "the type from this list (never look for type files). Types (and any you bred since):\n" +
      list,
    promptSnippet: `Hand a job to a background helper. Types: ${index || "none yet"}`,
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", description: "Which hamster (its type's name)" },
        task: { type: "string", description: "The job, with everything it needs to know" },
        again: {
          type: "boolean",
          description: "Send it even though a job of this type with nearly the same task is on its way (only when asked to)",
        },
      },
      required: ["type", "task"],
    } as any,
    execute: async (
      _id: string,
      params: { type: string; task: string; again?: boolean },
      _signal: unknown,
      _update: unknown,
      ctx: any,
    ) => {
      const sessionId: string | undefined = ctx?.sessionManager?.getSessionId?.();
      if (sessionId) senders.set(sessionId, pi);
      try {
        const same = params.again ? undefined : r.similar(params.type, params.task);
        if (same) {
          return text(
            `Not sent: hamster ${same.type} is already on it (job ${same.id}, ${same.status === "done" ? "done, its result is on its way to you" : same.status}): ` +
              `"${same.task.slice(0, 120)}". Its result comes by itself. To add to it, use hamster_steer; to send ` +
              "another anyway (only if asked), send again with again: true.",
          );
        }
        const job = r.send(params.type, params.task, {
          sessionId,
          sessionFile: ctx?.sessionManager?.getSessionFile?.(),
          cwd: ctx?.cwd,
        });
        return text(
          `Hamster ${job.type} is on it (job ${job.id}). Its result comes to you by itself when it is done: don't ` +
            "wait or check on it, and don't do its job yourself. Say in a few words that it's on its way and end your " +
            "turn; in a run with nobody listening, answer exactly [quiet].",
        );
      } catch (err) {
        return text((err as Error).message);
      }
    },
  });

  pi.registerTool({
    name: "hamster_check",
    label: "Check the hamsters",
    description:
      "How the hamsters are doing: without an id the running and recent jobs, with an id that job and its result. " +
      "For when someone asks, never to wait for a result: you are woken with it when the job is done.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "A job id" } },
    } as any,
    execute: async (_id: string, params: { id?: string }) => {
      if (params.id) {
        const job = r.get(params.id);
        return text(job ? r.describe(job) : `No job ${params.id}.`);
      }
      const recent = r.list().slice(-10).reverse();
      if (!recent.length) return text("No hamster jobs.");
      const now = Date.now();
      return text(
        recent
          .map((j) => {
            const since = j.started ?? j.created;
            const age = j.status === "running" ? ` for ${Math.round((now - since) / 60_000)} min` : "";
            return `${j.id} ${j.type} ${j.status}${age}: ${j.task.slice(0, 80)}`;
          })
          .join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "hamster_steer",
    label: "Steer a hamster",
    description: "Give a waiting or working hamster a note: a change of plan, something it should also do or know.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The job id" },
        note: { type: "string", description: "What it should know" },
      },
      required: ["id", "note"],
    } as any,
    execute: async (_id: string, params: { id: string; note: string }) => {
      const job = await r.steer(params.id, params.note);
      if (!job) return text(`No job ${params.id}.`);
      if (job.status === "running") return text(`Hamster ${job.type} (job ${job.id}) got the note.`);
      if (job.status === "queued") return text(`Job ${job.id} hasn't started: it gets the note with its task.`);
      return text(`Job ${job.id} is already ${job.status}.`);
    },
  });

  pi.registerTool({
    name: "hamster_squash",
    label: "Squash a hamster",
    description: "Stop a hamster's job.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The job id" } },
      required: ["id"],
    } as any,
    execute: async (_id: string, params: { id: string }) => {
      const job = r.cancel(params.id);
      return text(job ? `Job ${job.id}: ${job.status === "running" ? "stopping" : job.status}.` : `No job ${params.id}.`);
    },
  });

  pi.registerTool({
    name: "hamster_supplies",
    label: "Hamster supplies",
    description:
      "What a new hamster type can be made of: the folder for type files, the types there are (and files with " +
      "errors), the chat and image models with credentials, the tools and MCP servers. Use it when breeding a " +
      "hamster (see the hamster-breeding skill) and after writing a type file, to see that it loads.",
    parameters: {
      type: "object",
      properties: { provider: { type: "string", description: "Only this provider's models" } },
    } as any,
    execute: async (_id: string, params: { provider?: string }) => text(await supplies(r, params.provider?.trim() || undefined)),
  });

  pi.on("session_shutdown", (_ev: unknown, ctx: any) => {
    // the ctx of a session that was replaced throws on use: then there is nothing to forget here
    let id: string | undefined;
    try {
      id = ctx?.sessionManager?.getSessionId?.();
    } catch {
      return;
    }
    if (id && senders.get(id) === pi) senders.delete(id);
  });
}
