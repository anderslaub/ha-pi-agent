import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describeIndex, homeIndex, homeServer, homeTools } from "../src/hamcp.ts";

/** A fake Home Assistant MCP server: answers tools/call as SSE, counts the calls */
async function fakeMcp(states: Record<string, string>) {
  const calls: { name: string; args: any }[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const { params } = JSON.parse(body);
    calls.push({ name: params.name, args: params.arguments });
    let out: any = {};
    if (params.name === "ha_eval_template")
      out = { success: true, result: [["light.sofa", "Sofa lamp", "Ellie office", ""], ["light.hall", "Hall", "", ""], ["sensor.temp", "Office temperature", "Ellie office", "°C"]] };
    if (params.name === "ha_call_service") out = { success: true };
    if (params.name === "ha_get_state") out = { data: { success: true, states: Object.fromEntries(params.arguments.entity_id.map((i: string) => [i, { state: states[i] ?? "on", attributes: { unit_of_measurement: i.startsWith("sensor") ? "°C" : undefined } }])) } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(out) }] } })}\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/private_x`;
  return { calls, url, close: () => server.close() };
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hamcp-"));
  return { dir, mcp: path.join(dir, "mcp.json"), index: path.join(dir, "cache", "home-index.json") };
}

test("the server is the mcp.json entry that says Home Assistant (or HA_MCP_SERVER)", () => {
  const t = tmp();
  fs.writeFileSync(t.mcp, JSON.stringify({ mcpServers: { web: { url: "http://w" }, house: { url: "http://h/${X}", description: "Home Assistant: the lights" } } }));
  assert.equal(homeServer(t.mcp, { X: "p" })?.url, "http://h/p");
  assert.equal(homeServer(t.mcp, { HA_MCP_SERVER: "web" })?.name, "web");
});

test("the index is read from its file for a day, then built again; refresh builds it at once", async () => {
  const f = await fakeMcp({});
  const t = tmp();
  const server = { name: "ha", url: f.url, headers: {} };
  try {
    const a = await homeIndex(server, t.index);
    assert.equal(a.fresh, true);
    assert.equal(f.calls.length, 1);
    const b = await homeIndex(server, t.index);
    assert.equal(b.fresh, false);
    assert.equal(f.calls.length, 1);
    // the file's last change is more than 24 hours ago
    const old = (Date.now() - 25 * 3600_000) / 1000;
    fs.utimesSync(t.index, old, old);
    assert.equal((await homeIndex(server, t.index)).fresh, true);
    assert.equal((await homeIndex(server, t.index, { refresh: true })).fresh, true);
    assert.equal(f.calls.length, 3);
    assert.equal(describeIndex(a.index, "light"), 'Ellie office: light.sofa "Sofa lamp"\n(no area): light.hall "Hall"');
    assert.equal(describeIndex(a.index, "sensor", "office"), 'Ellie office: sensor.temp "Office temperature" [°C]');
  } finally {
    f.close();
  }
});

test("home_control makes one call, names the unreachable, and refuses the same call twice in a job", async () => {
  const f = await fakeMcp({ "light.hall": "unavailable" });
  const t = tmp();
  fs.writeFileSync(t.mcp, JSON.stringify({ mcpServers: { homeassistant: { url: f.url } } }));
  try {
    const tools = homeTools(t.mcp, t.index, {});
    const control = tools.control();
    const out = await control.execute("1", { service: "light.turn_on", entity_ids: ["light.sofa", "light.hall"] } as any, undefined as any, undefined as any, undefined as any);
    assert.equal(out.content[0].text, "Done, except unreachable: light.hall.");
    const call = f.calls.find((c) => c.name === "ha_call_service")!;
    assert.deepEqual(call.args, { domain: "light", service: "turn_on", entity_id: "light.sofa,light.hall", data: null });
    const again = await control.execute("2", { service: "light.turn_on", entity_ids: ["light.hall", "light.sofa"] } as any, undefined as any, undefined as any, undefined as any);
    assert.match(again.content[0].text, /not made twice/);
    // another job: its own guard
    const other = await tools.control().execute("3", { service: "light.turn_on", entity_ids: ["light.sofa"] } as any, undefined as any, undefined as any, undefined as any);
    assert.equal(other.content[0].text, "Done (1 entities).");
    const read = await tools.read.execute("4", { entity_ids: ["sensor.temp"] } as any, undefined as any, undefined as any, undefined as any);
    assert.equal(read.content[0].text, "sensor.temp: on °C");
  } finally {
    f.close();
  }
});
