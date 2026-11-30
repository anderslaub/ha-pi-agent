/**
 * A real pi session for a job: a fake OpenAI-compatible model server calls ollama_web_search (served by the same
 * fake), then answers. The first model in the type is unreachable: the second is used.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

function sse(res: http.ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

const chunk = (delta: unknown, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

test("a job runs as a pi session with its own tools and model, and falls back to the next model", async () => {
  const requests: any[] = [];
  const imageRequests: any[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      if (req.url === "/v1/images/generations") {
        imageRequests.push({ body, auth: req.headers.authorization });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString("base64") }] }));
        return;
      }
      if (req.url === "/api/web_search") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [{ title: "Cats win", url: "https://n.example", content: "They did." }] }));
        return;
      }
      requests.push(body);
      const toolResults = (body.messages ?? []).filter((m: any) => m.role === "tool");
      const names = (body.tools ?? []).map((t: any) => t.function.name);
      if (names.includes("make_image")) {
        if (!toolResults.length) {
          sse(res, [
            chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "make_image", arguments: '{"prompt":"a cat","file":"cat","width":512,"height":768}' } }] }),
            chunk({}, "tool_calls"),
          ]);
        } else {
          const saved = String(toolResults[0].content).match(/Saved: (\S+)/)?.[1] ?? "?";
          sse(res, [chunk({ role: "assistant", content: `${saved} - a cat` }), chunk({}, "stop")]);
        }
        return;
      }
      if (!toolResults.length) {
        sse(res, [
          chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ollama_web_search", arguments: '{"query":"news"}' } }] }),
          chunk({}, "tool_calls"),
        ]);
      } else {
        sse(res, [chunk({ role: "assistant", content: "1. Cats win (n.example)" }), chunk({}, "stop")]);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-agent-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ham-cwd-"));
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        down: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: [{ id: "m" }] },
        fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] },
        imgs: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-images", apiKey: "img-key", models: [{ id: "flux" }] },
      },
    }),
  );
  fs.mkdirSync(path.join(agentDir, "hamsters"));
  fs.writeFileSync(
    path.join(agentDir, "hamsters", "news.md"),
    "---\ndescription: News.\nmodels: [down/m, fake/m]\ntools: [ollama_web_search]\nresult: One line per headline.\n---\nYou find news.\n",
  );
  fs.writeFileSync(
    path.join(agentDir, "hamsters", "artist.md"),
    "---\ndescription: Images.\nmodels: [fake/m]\ntools: [make_image]\nimage_models: [imgs/nope, imgs/flux]\nreport: \"[Art] {result}\"\n---\nYou draw.\n",
  );
  fs.writeFileSync(
    path.join(agentDir, "hamsters", "sketch.md"),
    "---\ndescription: Pencil sketches.\nmodels: [imgs/flux]\n---\nA pencil sketch of {task}, on white paper.\n",
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OLLAMA_WEB_URL = `http://127.0.0.1:${port}`;
  process.env.OLLAMA_API_KEY = "k";

  try {
    const { JobStore } = await import("../src/jobs.ts");
    const { Runner } = await import("../src/runner.ts");
    const { piExecute } = await import("../src/session.ts");
    const { loadTypes } = await import("../src/types.ts");
    const { WEB_TOOLS } = await import("../src/web.ts");
    const { imageTool } = await import("../src/images.ts");
    const tools = new Map<string, any>(WEB_TOOLS.map((t) => [t.name, t]));
    tools.set("make_image", (c: any) => imageTool(c.models, c.type.imageModels, c.folder));
    const runner = new Runner(
      new JobStore(path.join(agentDir, "jobs.json")),
      () => loadTypes([path.join(agentDir, "hamsters")]),
      piExecute(tools, cwd),
    );
    const trace: any[] = [];
    runner.onEvent((e) => trace.push(e));
    const ended: any[] = [];
    let next!: (j: any) => void;
    runner.onFinished((j) => {
      ended.push({ ...j });
      next?.({ ...j });
    });
    const done = new Promise<any>((resolve) => (next = resolve));
    runner.send("news", "Latest news, please.", { cwd });
    const job = await done;
    assert.equal(job.status, "done", job.error);
    assert.equal(job.result, "1. Cats win (n.example)");
    assert.equal(job.model, "fake/m");
    assert.ok(job.sessionFile && fs.existsSync(job.sessionFile));
    // its trace: started, the first model failing (its answers with the error), then the task with its system
    // prompt again, the model's tool call, the tool, the answer, done
    const all = trace.filter((e) => e.job_id === job.id);
    const kinds = all.map((e) => (e.phase === "step" ? e.kind : e.phase));
    assert.equal(kinds[0], "started");
    const failed = kinds.indexOf("model_failed");
    assert.ok(failed > 0 && all.slice(2, failed).every((e) => e.kind === "assistant" && e.stop === "error"), kinds.join(","));
    const mine = [all[0], ...all.slice(failed + 1)];
    assert.deepEqual(mine.map((e) => (e.phase === "step" ? e.kind : e.phase)), ["started", "task", "assistant", "tool", "assistant", "done"]);
    assert.match(mine[1].system, /^You find news\./);
    assert.equal(mine[1].text, "Latest news, please.");
    assert.equal(mine[2].tool_calls[0].name, "ollama_web_search");
    assert.equal(mine[3].name, "ollama_web_search");
    assert.equal(mine[3].failed, false);
    assert.ok(mine[3].result.includes("Cats win"), mine[3].result);
    assert.equal(mine[4].text, "1. Cats win (n.example)");
    assert.equal(typeof mine[4].ms, "number");
    assert.equal(mine.at(-1).status, "done");
    assert.equal(mine.at(-1).session_file, job.sessionFile);

    const first = requests[0];
    // its own prompt with the result form, only its own tool
    assert.match(first.messages[0].content, /^You find news\./);
    assert.match(first.messages[0].content, /Its form:\nOne line per headline\./);
    assert.deepEqual(first.tools.map((t: any) => t.function.name), ["ollama_web_search"]);
    assert.ok(JSON.stringify(requests[1].messages).includes("Cats win"));
    // it made no files: its folder is gone
    assert.equal(job.files, undefined);
    assert.equal(fs.existsSync(job.folder), false);

    // a hamster that makes a file: saved in its folder, named in the result and the report
    const art = new Promise<any>((resolve) => (next = resolve));
    runner.send("artist", "Draw a cat.", { cwd });
    const drawn = await art;
    assert.equal(drawn.status, "done", drawn.error);
    assert.equal(drawn.files.length, 1);
    assert.match(drawn.files[0], /^hamster-work\/\d{4}-\d\d-\d\d-artist-\w+\/cat\.png$/);
    assert.deepEqual(fs.readFileSync(path.join(cwd, drawn.files[0])), PNG);
    assert.match(runner.describe(drawn), /^\[Art\] \/.*\/hamster-work\/.*\/cat\.png - a cat$/);
    // through pi's model registry: the image model of models.json, its key, the size asked for
    assert.equal(imageRequests.length, 1);
    assert.equal(imageRequests[0].auth, "Bearer img-key");
    assert.deepEqual(imageRequests[0].body, { model: "flux", prompt: "a cat", n: 1, size: "512x768", response_format: "b64_json" });

    // a hamster that is an image model: no session, its prompt around the task
    const sketched = new Promise<any>((resolve) => (next = resolve));
    runner.send("sketch", "a sleeping cat", { cwd });
    const sketch = await sketched;
    assert.equal(sketch.status, "done", sketch.error);
    assert.equal(sketch.model, "imgs/flux");
    assert.match(sketch.files[0], /-sketch-\w+\/sketch\.png$/);
    assert.match(sketch.result, /^Made an image: \/.*sketch\.png$/);
    assert.equal(imageRequests[1].body.prompt, "A pencil sketch of a sleeping cat, on white paper.");
  } finally {
    server.close();
  }
});
