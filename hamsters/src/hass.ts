/**
 * Home Assistant tools for fast single-purpose types (a lights helper, for one): `ha_entities` finds entities by
 * words (name, entity id, area) in one request, `ha_call` makes one service call on the entities found. No shell,
 * no files, no MCP round trips: a search and a call.
 *
 * Where Home Assistant is: `HA_URL` (its base address, e.g. http://homeassistant.local:8123) and `HA_TOKEN` (a
 * long-lived access token). Without `HA_URL`, the Home Assistant MCP server in pi's mcp.json is used (a server whose
 * url ends in /api/mcp: its address, and the token of its Authorization header, ${VAR} taken from the environment).
 * Nothing set: the tools say so.
 */
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface HassConfig {
  url: string;
  token: string;
}

const expand = (v: string, env: NodeJS.ProcessEnv) => v.replace(/\$\{(\w+)\}|\$(\w+)/g, (_m, a, b) => env[a ?? b] ?? "");

/** Where Home Assistant is: HA_URL/HA_TOKEN, else the Home Assistant server of pi's mcp.json; undefined: nowhere */
export function hassConfig(env: NodeJS.ProcessEnv = process.env, mcpFile?: string): HassConfig | undefined {
  const url = (env.HA_URL ?? "").trim().replace(/\/+$/, "");
  if (url) return { url, token: (env.HA_TOKEN ?? "").trim() };
  if (!mcpFile) return undefined;
  try {
    const json = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
    for (const s of Object.values<any>(json?.mcpServers ?? {})) {
      if (s?.enabled === false || typeof s?.url !== "string") continue;
      const u = expand(s.url, env).trim();
      if (!/\/api\/mcp\/?$/.test(u)) continue;
      const headers: Record<string, string> = s.headers ?? {};
      const auth = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
      const token = auth ? expand(String(auth), env).replace(/^Bearer\s+/i, "").trim() : (env.HA_TOKEN ?? "").trim();
      return { url: u.replace(/\/api\/mcp\/?$/, ""), token };
    }
  } catch {
    // no mcp.json
  }
  return undefined;
}

async function request(cfg: HassConfig, method: string, pathName: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(10_000);
  const res = await fetch(`${cfg.url}${pathName}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Home Assistant answered HTTP ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface Entity {
  entity_id: string;
  name: string;
  state: string;
  area: string;
}

const DOMAIN = /^[a-z_]+$/;

/** Every entity (of a domain) with its name, state and area, in one request (the template API knows areas) */
export async function entities(cfg: HassConfig, domain?: string, signal?: AbortSignal): Promise<Entity[]> {
  if (domain && !DOMAIN.test(domain)) throw new Error(`"${domain}" is not a domain (light, switch, cover, ...)`);
  const source = domain ? `states.${domain}` : "states";
  const template =
    "{%- set ns = namespace(out=[]) -%}" +
    `{%- for s in ${source} -%}` +
    "{%- set ns.out = ns.out + [[s.entity_id, s.name, s.state, area_name(s.entity_id) or '']] -%}" +
    "{%- endfor -%}{{ ns.out | tojson }}";
  const raw = await request(cfg, "POST", "/api/template", { template }, signal);
  const rows: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(rows)) return [];
  return rows.map((r: any[]) => ({ entity_id: String(r[0]), name: String(r[1] ?? ""), state: String(r[2] ?? ""), area: String(r[3] ?? "") }));
}

const norm = (t: string) => t.toLowerCase().normalize("NFKC").replace(/[_.]+/g, " ");

/** The entities matching every word of the query (in its name, id or area), best first */
export function match(list: Entity[], query: string): Entity[] {
  const words = norm(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return list;
  const scored: { e: Entity; score: number }[] = [];
  for (const e of list) {
    const hay = `${norm(e.entity_id)} ${norm(e.name)} ${norm(e.area)}`;
    if (!words.every((w) => hay.includes(w))) continue;
    // whole-area and whole-name matches first
    const area = norm(e.area);
    const score = (words.join(" ") === area ? 2 : 0) + (norm(e.name).includes(words.join(" ")) ? 1 : 0);
    scored.push({ e, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.e.entity_id.localeCompare(b.e.entity_id)).map((x) => x.e);
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });
const MAX_LISTED = 30;

const line = (e: Entity) => `${e.entity_id} "${e.name}"${e.area ? ` (${e.area})` : ""}: ${e.state}`;

/** `ha_entities`: one search, the entities with their state and area */
export function entitiesTool(config: () => HassConfig | undefined): ToolDefinition<any, any> {
  return {
    name: "ha_entities",
    label: "Find Home Assistant entities",
    description:
      "Find Home Assistant entities in one search: by words of their name, entity id or area (a room), optionally " +
      "of one domain (light, switch, cover, climate, media_player, ...). Returns entity id, name, area and state.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to match: a room, a name (e.g. \"living room\", \"desk lamp\"); empty: all of the domain" },
        domain: { type: "string", description: "Only this domain, e.g. light" },
      },
    } as any,
    execute: async (_id: string, params: { query?: string; domain?: string }, signal?: AbortSignal) => {
      const cfg = config();
      if (!cfg) return text("Home Assistant isn't set up for this (HA_URL and HA_TOKEN, or its MCP server in mcp.json).");
      const domain = params.domain?.trim().toLowerCase() || undefined;
      const all = await entities(cfg, domain, signal);
      const found = match(all, String(params.query ?? ""));
      if (!found.length) {
        const areas = [...new Set(all.map((e) => e.area).filter(Boolean))].sort();
        return text(`No ${domain ?? "entity"} matches "${params.query ?? ""}".${areas.length ? ` Areas with ${domain ?? "entities"}: ${areas.join(", ")}.` : ""}`);
      }
      const shown = found.slice(0, MAX_LISTED).map(line).join("\n");
      return text(found.length > MAX_LISTED ? `${shown}\n(${found.length - MAX_LISTED} more: search with more words)` : shown);
    },
  };
}

/** `ha_call`: one service call on entities; the same call twice in a job is refused (it was done) */
export function callTool(config: () => HassConfig | undefined): ToolDefinition<any, any> {
  const done = new Map<string, string>();
  return {
    name: "ha_call",
    label: "Call a Home Assistant service",
    description:
      "Call one Home Assistant service on entities, e.g. light.turn_on with entity_ids [\"light.a\", \"light.b\"] and " +
      "data {\"brightness_pct\": 40}. Put every entity in one call. Returns the states after the call: trust them, " +
      "don't call again to make sure.",
    parameters: {
      type: "object",
      properties: {
        domain: { type: "string", description: "The service's domain, e.g. light" },
        service: { type: "string", description: "The service, e.g. turn_on, turn_off, toggle" },
        entity_ids: { type: "array", items: { type: "string" }, description: "The entities (from ha_entities)" },
        data: { type: "object", description: "Extra service data, e.g. {\"brightness_pct\": 40} or {\"color_name\": \"red\"}" },
      },
      required: ["domain", "service", "entity_ids"],
    } as any,
    execute: async (
      _id: string,
      params: { domain: string; service: string; entity_ids: string[] | string; data?: Record<string, unknown> },
      signal?: AbortSignal,
    ) => {
      const cfg = config();
      if (!cfg) return text("Home Assistant isn't set up for this (HA_URL and HA_TOKEN, or its MCP server in mcp.json).");
      const domain = String(params.domain ?? "").trim().toLowerCase();
      const service = String(params.service ?? "").trim().toLowerCase();
      if (!DOMAIN.test(domain) || !DOMAIN.test(service)) return text("Give a domain and a service, e.g. light and turn_on.");
      const ids = (Array.isArray(params.entity_ids) ? params.entity_ids : String(params.entity_ids ?? "").split(","))
        .map((x) => String(x).trim())
        .filter(Boolean);
      if (!ids.length) return text("Give the entity ids (find them with ha_entities).");
      const data = params.data && typeof params.data === "object" ? params.data : {};
      const key = JSON.stringify([domain, service, [...ids].sort(), data]);
      const before = done.get(key);
      if (before) return text(`This exact call was already made in this job. Its result: ${before}`);
      const changed = await request(cfg, "POST", `/api/services/${domain}/${service}`, { ...data, entity_id: ids }, signal);
      const states: { entity_id?: string; state?: string }[] = Array.isArray(changed) ? changed : [];
      const byId = new Map(states.map((s) => [String(s.entity_id), String(s.state)]));
      const parts = ids.map((id) => (byId.has(id) ? `${id}: ${byId.get(id)}` : `${id}: unchanged (already so, or unavailable)`));
      const result = `Done ${domain}.${service}. ${parts.join("; ")}.`;
      done.set(key, result);
      return text(result);
    },
  };
}

/** The tools as hamster types name them; the call tool is made per job (its "already done" memory) */
export function hassTools(mcpFile?: string): { entities: ToolDefinition<any, any>; call: () => ToolDefinition<any, any> } {
  const config = () => hassConfig(process.env, mcpFile);
  return { entities: entitiesTool(config), call: () => callTool(config) };
}

export const MCP_FILE = (agentDir: string) => path.join(agentDir, "mcp.json");
