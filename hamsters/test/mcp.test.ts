/**
 * A hamster whose type names "mcp" reaches pi's MCP servers (mcp.json) through codemode: a real pi session against
 * a fake model and a fake MCP server (test/fixtures/mcp-server.mjs).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const chunk = (delta: unknown, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

function sse(res: http.ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

test("a hamster with tools [mcp] calls an MCP server's tool through codemode", async () => {
  const requests: any[] = [];
  const script = 'const r = await tools.mcp__home__turn_on({ entity_id: "light.kitchen" });\nreturn r.content[0].text;';
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      requests.push(body);
      const results = (body.messages ?? []).filter((m: any) => m.role === "tool");
      if (!results.length) {
        sse(res, [
          chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "codemode", arguments: JSON.stringify({ code: script }) } }] }),
          chunk({}, "tool_calls"),
        ]);
      } else {
        const said = JSON.stringify(results.at(-1).content);
        sse(res, [chunk({ role: "assistant", content: said.includes("turned on light.kitchen") ? "Kitchen light on." : `Failed: ${said}` }), chunk({}, "stop")]);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-mcp-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ham-mcp-cwd-"));
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } } }),
  );
  fs.writeFileSync(
    path.join(agentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { home: { command: process.execPath, args: [path.join(import.meta.dirname, "fixtures", "mcp-server.mjs")], description: "The home" } } }),
  );
  fs.mkdirSync(path.join(agentDir, "hamsters"));
  fs.writeFileSync(
    path.join(agentDir, "hamsters", "lights.md"),
    "---\ndescription: Lights.\nmodels: [fake/m]\ntools: [mcp]\n---\nYou switch lights with the home's MCP tools.\n",
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const { JobStore } = await import("../src/jobs.ts");
    const { Runner } = await import("../src/runner.ts");
    const { piExecute } = await import("../src/session.ts");
    const { loadTypes } = await import("../src/types.ts");
    const runner = new Runner(
      new JobStore(path.join(agentDir, "jobs.json")),
      () => loadTypes([path.join(agentDir, "hamsters")]),
      piExecute(new Map(), cwd),
    );
    const done = new Promise<any>((resolve) => runner.onFinished((j) => resolve({ ...j })));
    runner.send("lights", "Turn on the kitchen light.", { cwd });
    const job = await done;
    assert.equal(job.status, "done", job.error);
    assert.equal(job.result, "Kitchen light on.", JSON.stringify(requests.at(-1)?.messages?.at(-1)));
    const names = requests[0].tools.map((t: any) => t.function.name);
    assert.ok(names.includes("codemode"), names.join(", "));
    assert.ok(!names.includes("bash"), "only the tools it names");
  } finally {
    server.close();
  }
});
