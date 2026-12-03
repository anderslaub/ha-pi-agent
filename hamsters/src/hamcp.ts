/**
 * Home Assistant through its MCP server, for a fast home helper (lights, switches, sensors):
 *
 * - `home_index`: the areas and their lights, switches and sensors (entity id, name, unit), from a file kept for
 *   24 hours (`HOME_INDEX_MAX_AGE_H`); older, missing or `refresh: true`: built again with one template render.
 * - `home_control`: one service call (light.turn_on, switch.toggle, ...) on entities, then their states; the ones
 *   that are unavailable are named.
 * - `home_read`: the state of sensors or other entities.
 *
 * The server: `HA_MCP_SERVER` (its name in pi's mcp.json), else the first server whose name or description says
 * Home Assistant. Its tools used: ha_eval_template, ha_call_service, ha_get_state (ha-mcp). Its best-practice skill
 * (ha_get_skill_guide) is for automations, dashboards and the like, not for switching or reading, so it is not
 * loaded: that would cost a round trip per job.
 */
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface McpServer {
  name: string;
  url: string;
  headers: Record<string, string>;
}

const expand = (v: string, env: NodeJS.ProcessEnv) => v.replace(/\$\{(\w+)\}/g, (_, k) => env[k] ?? "");

/** The Home Assistant MCP server in pi's mcp.json, or undefined */
export function homeServer(mcpFile: string, env: NodeJS.ProcessEnv = process.env): McpServer | undefined {
  let servers: Record<string, any>;
  try {
    servers = JSON.parse(fs.readFileSync(mcpFile, "utf8"))?.mcpServers ?? {};
  } catch {
    return undefined;
  }
  const wanted = env.HA_MCP_SERVER?.trim();
  const ha = /home.?assistant/i;
  const entry = Object.entries(servers).find(([name, s]) =>
    wanted ? name === wanted : ha.test(name) || ha.test(String(s?.description ?? "")),
  );
  if (!entry || typeof entry[1]?.url !== "string") return undefined;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries<any>(entry[1].headers ?? {})) headers[k] = expand(String(v), env);
  return { name: entry[0], url: expand(entry[1].url, env), headers };
}

/** One MCP tool call over streamable HTTP (one request; the server answers JSON or one SSE message) */
export async function mcpCall(server: McpServer, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(15_000);
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...server.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`the Home Assistant MCP server answered HTTP ${res.status}: ${body.slice(0, 200)}`);
  const data = body.split("\n").find((l) => l.startsWith("data:"));
  const msg = JSON.parse(data ? data.slice(5) : body);
  if (msg.error) throw new Error(`${tool}: ${msg.error.message ?? JSON.stringify(msg.error)}`);
  const text = (msg.result?.content ?? []).map((c: any) => c.text ?? "").join("");
  if (msg.result?.isError) throw new Error(`${tool}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface IndexEntity {
  id: string;
  name: string;
  area: string;
  unit?: string;
}

export interface HomeIndex {
  built: number;
  entities: IndexEntity[];
}

const DOMAINS = ["light", "switch", "sensor", "binary_sensor"];
const TEMPLATE =
  "{%- set ns = namespace(out=[]) -%}" +
  `{%- for s in states if s.domain in ${JSON.stringify(DOMAINS).replace(/"/g, "'")} -%}` +
  "{%- set ns.out = ns.out + [[s.entity_id, s.name, area_name(s.entity_id) or '', s.attributes.unit_of_measurement or '']] -%}" +
  "{%- endfor -%}{{ ns.out | tojson }}";

export const maxAgeMs = (env: NodeJS.ProcessEnv = process.env) => Number(env.HOME_INDEX_MAX_AGE_H || 24) * 3600_000;

/** The index from its file when younger than maxAge (by the file's last change), else built again and written */
export async function homeIndex(
  server: McpServer,
  file: string,
  opts: { refresh?: boolean; maxAge?: number; now?: number; signal?: AbortSignal } = {},
): Promise<{ index: HomeIndex; fresh: boolean }> {
  const now = opts.now ?? Date.now();
  if (!opts.refresh) {
    try {
      if (now - fs.statSync(file).mtimeMs <= (opts.maxAge ?? maxAgeMs())) {
        return { index: JSON.parse(fs.readFileSync(file, "utf8")), fresh: false };
      }
    } catch {
      // no file (or a broken one): build it
    }
  }
  const out = await mcpCall(server, "ha_eval_template", { template: TEMPLATE }, opts.signal);
  const rows: unknown = typeof out?.result === "string" ? JSON.parse(out.result) : out?.result;
  if (!Array.isArray(rows)) throw new Error("Home Assistant did not return the entity list");
  const index: HomeIndex = {
    built: now,
    entities: rows.map((r: any[]) => ({
      id: String(r[0]),
      name: String(r[1] ?? ""),
      area: String(r[2] ?? ""),
      ...(r[3] ? { unit: String(r[3]) } : {}),
    })),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(index));
  return { index, fresh: true };
}

const KINDS: Record<string, string[]> = { light: ["light"], switch: ["switch"], sensor: ["sensor", "binary_sensor"] };
const NO_AREA = "(no area)";

/** The index as text, by area: `Area: id "name", ...`; only a kind's entities, and/or those whose words match */
export function describeIndex(index: HomeIndex, kind?: string, query?: string): string {
  const domains = kind && KINDS[kind] ? KINDS[kind] : undefined;
  const words = (query ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const byArea = new Map<string, string[]>();
  for (const e of index.entities) {
    if (domains && !domains.includes(e.id.split(".")[0])) continue;
    const hay = `${e.id} ${e.name} ${e.area}`.toLowerCase().replace(/_/g, " ");
    if (words.length && !words.some((w) => hay.includes(w))) continue;
    const area = e.area || NO_AREA;
    byArea.set(area, [...(byArea.get(area) ?? []), `${e.id} "${e.name}"${e.unit ? ` [${e.unit}]` : ""}`]);
  }
  if (!byArea.size) return query ? `Nothing matches "${query}".` : "No such entities.";
  const areas = [...byArea.keys()].sort((a, b) => (a === NO_AREA ? 1 : b === NO_AREA ? -1 : a.localeCompare(b)));
  return areas.map((a) => `${a}: ${byArea.get(a)!.join(", ")}`).join("\n");
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
const UNREACHABLE = new Set(["unavailable", "unknown"]);

/** The states of entities as {id: state}, through ha_get_state */
async function states(server: McpServer, ids: string[], signal?: AbortSignal): Promise<Record<string, string>> {
  const raw = await mcpCall(server, "ha_get_state", { entity_id: ids, fields: ["state"] }, signal);
  // ha-mcp answers {data: {states: {id: {state}}}}
  const out = raw?.data ?? raw;
  const got: Record<string, string> = {};
  if (ids.length === 1 && out?.state !== undefined) got[ids[0]] = String(out.state?.state ?? out.state);
  for (const [id, s] of Object.entries<any>(out?.states ?? {})) got[id] = String(s?.state ?? s);
  if (ids.length === 1 && !Object.keys(got).length && out?.data?.state !== undefined) got[ids[0]] = String(out.data.state);
  return got;
}

export function homeTools(mcpFile: string, indexFile: string, env: NodeJS.ProcessEnv = process.env) {
  const server = () => {
    const s = homeServer(mcpFile, env);
    if (!s) throw new Error("no Home Assistant MCP server in mcp.json (set HA_MCP_SERVER to its name)");
    return s;
  };
  const index: ToolDefinition<any, any> = {
    name: "home_index",
    label: "Home index",
    description:
      "The home's areas and their lights, switches and sensors (entity id, name, unit), from a list kept for a day. " +
      "kind: light, switch or sensor (default: all); query: words to narrow it down (any of them matches); " +
      "refresh: true only when told the home changed (new devices, renamed areas).",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", description: "light, switch or sensor (default: all)" },
        query: { type: "string", description: "words to narrow the list down, e.g. an area or a name" },
        refresh: { type: "boolean", description: "true only when the home changed: builds the list again" },
      },
    } as any,
    async execute(_id: string, p: { kind?: string; query?: string; refresh?: boolean }, signal?: AbortSignal) {
      const { index: idx } = await homeIndex(server(), indexFile, { refresh: p.refresh === true, maxAge: maxAgeMs(env), signal });
      return text(describeIndex(idx, p.kind, p.query));
    },
  };
  // a new one per job: the same call is refused within one job
  const makeControl = (): ToolDefinition<any, any> => {
  const calls = new Set<string>();
  return {
    name: "home_control",
    label: "Home control",
    description:
      "One Home Assistant service call on entities, e.g. service \"light.turn_on\" with entity_ids [\"light.a\", " +
      "\"light.b\"] and data {\"brightness_pct\": 30}. Returns which entities are unreachable, if any.",
    parameters: {
      type: "object",
      properties: {
        service: { type: "string", description: "domain.service, e.g. light.turn_on, light.turn_off, switch.toggle" },
        entity_ids: { type: "array", items: { type: "string" }, description: "the entity ids from home_index" },
        data: { type: "object", description: "extra service data, e.g. {\"brightness_pct\": 30} or {\"color_name\": \"warm white\"}" },
      },
      required: ["service", "entity_ids"],
    } as any,
    async execute(_id: string, p: { service: string; entity_ids: string[]; data?: Record<string, unknown> }, signal?: AbortSignal) {
      const [domain, service] = p.service.split(".");
      if (!domain || !service) return text(`"${p.service}" is not a service: write it as domain.service (light.turn_on)`);
      const ids = [...new Set(p.entity_ids.map((i) => i.trim()).filter(Boolean))];
      if (!ids.length) return text("No entities given.");
      const key = JSON.stringify([p.service, [...ids].sort(), p.data ?? {}]);
      if (calls.has(key)) return text("Already done in this job: the same call is not made twice.");
      calls.add(key);
      const s = server();
      await mcpCall(s, "ha_call_service", { domain, service, entity_id: ids.join(","), data: p.data ?? null }, signal);
      const now = await states(s, ids, signal).catch(() => ({}) as Record<string, string>);
      const down = ids.filter((i) => UNREACHABLE.has(now[i] ?? ""));
      return text(down.length ? `Done, except unreachable: ${down.join(", ")}.` : `Done (${ids.length} entities).`);
    },
  };
  };
  const read: ToolDefinition<any, any> = {
    name: "home_read",
    label: "Home read",
    description: "The current state (with unit) of sensors or other entities, by entity id.",
    parameters: {
      type: "object",
      properties: { entity_ids: { type: "array", items: { type: "string" }, description: "the entity ids from home_index" } },
      required: ["entity_ids"],
    } as any,
    async execute(_id: string, p: { entity_ids: string[] }, signal?: AbortSignal) {
      const ids = [...new Set(p.entity_ids.map((i) => i.trim()).filter(Boolean))];
      if (!ids.length) return text("No entities given.");
      const raw = await mcpCall(server(), "ha_get_state", { entity_id: ids, fields: ["state", "attributes"], attribute_keys: ["unit_of_measurement", "friendly_name"] }, signal);
      const out = raw?.data ?? raw;
      const records: [string, any][] =
        ids.length === 1 && !out?.states ? [[ids[0], out]] : Object.entries<any>(out?.states ?? {});
      if (!records.length) return text(`No state for ${ids.join(", ")}.`);
      return text(
        records
          .map(([id, r]) => `${id}${r?.attributes?.friendly_name ? ` "${r.attributes.friendly_name}"` : ""}: ${r?.state ?? "?"}${r?.attributes?.unit_of_measurement ? ` ${r.attributes.unit_of_measurement}` : ""}`)
          .join("\n"),
      );
    },
  };
  return { index, control: makeControl, read };
}
