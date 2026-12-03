import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { callTool, entitiesTool, hassConfig, match } from "../src/hass.ts";
import type { Entity } from "../src/hass.ts";
import { parseType } from "../src/types.ts";

const ROWS = [
  ["light.living_room_ceiling", "Ceiling", "off", "Living room"],
  ["light.living_room_floor", "Floor lamp", "off", "Living room"],
  ["light.kitchen", "Kitchen", "on", "Kitchen"],
  ["light.desk", "Desk lamp", "unavailable", "Office"],
];

/** A fake Home Assistant: the template API (entities with areas) and services */
async function fakeHass() {
  const calls: { path: string; body: any; auth?: string }[] = [];
  const s = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      calls.push({ path: req.url ?? "", body, auth: req.headers.authorization });
      if (req.headers.authorization !== "Bearer t-ha") {
        res.writeHead(401);
        res.end("401: Unauthorized");
        return;
      }
      if (req.url === "/api/template") {
        const domain = /for s in states\.(\w+)/.exec(body.template)?.[1];
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(JSON.stringify(ROWS.filter((r) => !domain || r[0].startsWith(`${domain}.`))));
        return;
      }
      if (req.url?.startsWith("/api/services/")) {
        const ids: string[] = body.entity_id;
        res.writeHead(200, { "Content-Type": "application/json" });
        // the unavailable one doesn't change
        res.end(JSON.stringify(ids.filter((id) => id !== "light.desk").map((id) => ({ entity_id: id, state: "on" }))));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  return { url, calls, close: () => s.close() };
}

const run = (tool: any, params: any) => tool.execute("t", params, undefined, undefined, undefined);
const out = (r: any) => r.content[0].text as string;

test("where Home Assistant is: HA_URL/HA_TOKEN, else its MCP server in mcp.json, else nowhere", () => {
  assert.deepEqual(hassConfig({ HA_URL: "http://ha:8123/", HA_TOKEN: "x" }), { url: "http://ha:8123", token: "x" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-mcp-"));
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        other: { url: "http://x/mcp" },
        home: { url: "http://ha.local:8123/api/mcp", headers: { Authorization: "Bearer ${HA_TOKEN}" } },
      },
    }),
  );
  assert.deepEqual(hassConfig({ HA_TOKEN: "secret" }, file), { url: "http://ha.local:8123", token: "secret" });
  assert.equal(hassConfig({}, path.join(dir, "none.json")), undefined);
  assert.equal(hassConfig({}), undefined);
});

test("matching: every word in the name, id or area; a whole area first", () => {
  const list: Entity[] = ROWS.map(([entity_id, name, state, area]) => ({ entity_id, name, state, area }));
  assert.deepEqual(match(list, "living room").map((e) => e.entity_id), ["light.living_room_ceiling", "light.living_room_floor"]);
  assert.deepEqual(match(list, "desk").map((e) => e.entity_id), ["light.desk"]);
  assert.deepEqual(match(list, "kitchen ceiling"), []);
  assert.equal(match(list, "").length, 4);
});

test("ha_entities: one search with areas and states; nothing found lists the areas", async () => {
  const ha = await fakeHass();
  const tool = entitiesTool(() => ({ url: ha.url, token: "t-ha" }));
  try {
    const r = out(await run(tool, { query: "living room", domain: "light" }));
    assert.equal(r, 'light.living_room_ceiling "Ceiling" (Living room): off\nlight.living_room_floor "Floor lamp" (Living room): off');
    assert.equal(ha.calls.length, 1);
    assert.match(ha.calls[0].body.template, /states\.light/);
    assert.match(out(await run(tool, { query: "garage", domain: "light" })), /No light matches "garage"\. Areas with light: Kitchen, Living room, Office\./);
    await assert.rejects(run(tool, { domain: "light; rm" }), /not a domain/);
  } finally {
    ha.close();
  }
});

test("ha_call: one call for all entities, the states after it, and the same call again is refused", async () => {
  const ha = await fakeHass();
  const tool = callTool(() => ({ url: ha.url, token: "t-ha" }));
  try {
    const params = { domain: "light", service: "turn_on", entity_ids: ["light.living_room_ceiling", "light.desk"], data: { brightness_pct: 40 } };
    const r = out(await run(tool, params));
    assert.equal(r, "Done light.turn_on. light.living_room_ceiling: on; light.desk: unchanged (already so, or unavailable).");
    assert.deepEqual(ha.calls[0], {
      path: "/api/services/light/turn_on",
      body: { brightness_pct: 40, entity_id: ["light.living_room_ceiling", "light.desk"] },
      auth: "Bearer t-ha",
    });
    // "to be sure": not again
    const again = out(await run(tool, { ...params, entity_ids: ["light.desk", "light.living_room_ceiling"] }));
    assert.match(again, /already made in this job/);
    assert.equal(ha.calls.length, 1);
    // a different call is fine
    await run(tool, { domain: "light", service: "turn_off", entity_ids: "light.kitchen" });
    assert.equal(ha.calls.length, 2);
    assert.match(out(await run(tool, { domain: "light", service: "turn_on", entity_ids: [] })), /entity ids/);
    assert.match(out(await run(tool, { domain: "../x", service: "turn_on", entity_ids: ["a"] })), /domain and a service/);
    // a fresh tool (the next job) may make it again
    await run(callTool(() => ({ url: ha.url, token: "t-ha" })), params);
    assert.equal(ha.calls.length, 3);
  } finally {
    ha.close();
  }
});

test("without Home Assistant set up, the tools say so; a wrong token gives HA's answer", async () => {
  assert.match(out(await run(entitiesTool(() => undefined), { query: "x" })), /isn't set up/);
  assert.match(out(await run(callTool(() => undefined), { domain: "light", service: "turn_on", entity_ids: ["a"] })), /isn't set up/);
  const ha = await fakeHass();
  try {
    await assert.rejects(run(entitiesTool(() => ({ url: ha.url, token: "wrong" })), { query: "x" }), /HTTP 401/);
  } finally {
    ha.close();
  }
});

test("the home example: a small model, the three MCP home tools, no shell or files, result only", () => {
  const file = path.join(import.meta.dirname, "..", "examples", "home.example.md");
  const t = parseType(file, fs.readFileSync(file, "utf8"));
  if (typeof t === "string") throw new Error(t);
  assert.equal(t.name, "home");
  assert.deepEqual(t.tools, ["home_index", "home_control", "home_read"]);
  assert.ok(t.maxTurns <= 5);
  assert.ok(t.timeoutMinutes <= 1);
  assert.ok(t.index.length <= 60);
  assert.equal(t.report, "");
  for (const tool of ["bash", "read", "ls", "find", "mcp"]) assert.ok(!t.tools.includes(tool));
});
