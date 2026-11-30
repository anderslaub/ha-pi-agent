/**
 * Web tools for hamsters, through Ollama's web search API (https://ollama.com, OLLAMA_API_KEY; OLLAMA_WEB_URL for
 * another address): ollama_web_search finds pages, ollama_web_fetch reads one.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const SEARCH_SNIPPET = 700;
const FETCH_TEXT = 12_000;

function base(): string {
  return (process.env.OLLAMA_WEB_URL || "https://ollama.com").replace(/\/+$/, "");
}

async function call(pathName: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const key = process.env.OLLAMA_API_KEY;
  if (!key) throw new Error("OLLAMA_API_KEY is not set: web search isn't available");
  const res = await fetch(`${base()}${pathName}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`web ${pathName.split("/").pop()} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

export const webSearch: ToolDefinition<any, any> = {
  name: "ollama_web_search",
  label: "Web search",
  description: "Search the web. Returns titles, addresses and the start of each page.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to search for" },
      max_results: { type: "number", description: "How many results (1-10, default 5)" },
    },
    required: ["query"],
  } as any,
  execute: async (_id: string, params: { query: string; max_results?: number }, signal?: AbortSignal) => {
    const max = Math.min(10, Math.max(1, Math.round(Number(params.max_results) || 5)));
    const r = await call("/api/web_search", { query: String(params.query ?? ""), max_results: max }, signal);
    const results: { title?: string; url?: string; content?: string }[] = r?.results ?? [];
    if (!results.length) return text("No results.");
    return text(
      results
        .map((x, i) => `${i + 1}. ${x.title ?? "(no title)"}\n${x.url ?? ""}\n${(x.content ?? "").slice(0, SEARCH_SNIPPET)}`)
        .join("\n\n"),
    );
  },
};

export const webFetch: ToolDefinition<any, any> = {
  name: "ollama_web_fetch",
  label: "Read a web page",
  description: "Read one web page by its address: its title and text.",
  parameters: {
    type: "object",
    properties: { url: { type: "string", description: "The page's address (https://...)" } },
    required: ["url"],
  } as any,
  execute: async (_id: string, params: { url: string }, signal?: AbortSignal) => {
    const url = String(params.url ?? "");
    if (!/^https?:\/\//i.test(url)) return text("Give a full address starting with https://");
    const r = await call("/api/web_fetch", { url }, signal);
    const body = String(r?.content ?? "");
    return text(`${r?.title ?? url}\n\n${body.slice(0, FETCH_TEXT)}${body.length > FETCH_TEXT ? "\n(cut off)" : ""}`);
  },
};

export const WEB_TOOLS = [webSearch, webFetch];
