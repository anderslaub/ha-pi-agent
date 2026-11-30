// A tiny MCP server over stdio for the tests: one tool, turn_on(entity_id)
import readline from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const tools = [
  {
    name: "turn_on",
    description: "Turn on an entity",
    inputSchema: { type: "object", properties: { entity_id: { type: "string" } }, required: ["entity_id"] },
  },
];
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return; // notifications
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "home", version: "1" } } });
  } else if (m.method === "tools/list") {
    send({ id: m.id, result: { tools } });
  } else if (m.method === "tools/call") {
    send({ id: m.id, result: { content: [{ type: "text", text: `turned on ${m.params?.arguments?.entity_id}` }] } });
  } else if (m.method === "ping") {
    send({ id: m.id, result: {} });
  } else {
    send({ id: m.id, error: { code: -32601, message: "no such method" } });
  }
});
