import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { webFetch, webSearch } from "../src/web.ts";

async function server(handler: (path: string, body: any, auth?: string) => [number, unknown]) {
  const s = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const [status, out] = handler(req.url ?? "", JSON.parse(data || "{}"), req.headers.authorization);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => s.close() };
}

const run = (tool: any, params: any) => tool.execute("t", params, undefined, undefined, undefined);

test("web search and fetch through Ollama's API, with the key", async () => {
  const seen: any[] = [];
  const s = await server((p, body, auth) => {
    seen.push({ p, body, auth });
    if (p === "/api/web_search") return [200, { results: [{ title: "Big news", url: "https://n.example/1", content: "It happened." }] }];
    return [200, { title: "Page", content: "x".repeat(20_000) }];
  });
  process.env.OLLAMA_WEB_URL = s.url;
  process.env.OLLAMA_API_KEY = "k-test";
  try {
    const r = await run(webSearch, { query: "news", max_results: 50 });
    assert.match(r.content[0].text, /1\. Big news\nhttps:\/\/n\.example\/1\nIt happened\./);
    assert.deepEqual(seen[0], { p: "/api/web_search", body: { query: "news", max_results: 10 }, auth: "Bearer k-test" });
    const f = await run(webFetch, { url: "https://n.example/1" });
    assert.match(f.content[0].text, /^Page\n\n/);
    assert.match(f.content[0].text, /\(cut off\)$/);
    const bad = await run(webFetch, { url: "file:///etc/passwd" });
    assert.match(bad.content[0].text, /full address/);
  } finally {
    s.close();
  }
});

test("without a key: a clear error", async () => {
  delete process.env.OLLAMA_API_KEY;
  await assert.rejects(() => run(webSearch, { query: "x" }), /OLLAMA_API_KEY is not set/);
});

test("an error from the service is passed on", async () => {
  const s = await server(() => [401, { error: "unauthorized" }]);
  process.env.OLLAMA_WEB_URL = s.url;
  process.env.OLLAMA_API_KEY = "bad";
  try {
    await assert.rejects(() => run(webSearch, { query: "x" }), /HTTP 401/);
  } finally {
    s.close();
  }
});
