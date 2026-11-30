import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { imageFile, imageProviders, makeImages, openaiImages, sizeOf, sniffType, splitRef } from "../src/images.ts";

const PNG = Buffer.from([137, 80, 78, 71, 1]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 1]);

test("image providers in models.json: only providers of image models, as pi image model registrations", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-img-"));
  const file = path.join(dir, "models.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      providers: {
        chat: { baseUrl: "http://c/v1", api: "openai-completions", models: [{ id: "m" }] },
        mixed: { baseUrl: "http://m/v1", api: "openai-completions", models: [{ id: "m" }, { id: "i", api: "openai-images" }] },
        sd: { baseUrl: "http://sd/v1", api: "openai-images", apiKey: "$SD_KEY", models: [{ id: "flux", name: "Flux" }] },
      },
    }),
  );
  const found = imageProviders(file);
  assert.deepEqual(found.map(([id]) => id), ["sd"]);
  const cfg = found[0][1] as any;
  assert.equal(cfg.apiKey, "$SD_KEY");
  assert.deepEqual(cfg.models[0], {
    id: "flux",
    name: "Flux",
    type: "image",
    api: "openai-images",
    input: ["text"],
    output: ["image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(typeof cfg.images["openai-images"].generateImages, "function");
  assert.deepEqual(imageProviders(path.join(dir, "none.json")), []);
});

test("the OpenAI images API: base64 or a URL back, errors as errorMessage, no key sent for 'none'", async () => {
  const calls: { url: string; init?: any }[] = [];
  const fake = (async (url: string, init?: any) => {
    calls.push({ url, init });
    if (url === "http://img/1.jpg") return new Response(JPG);
    const body = JSON.parse(init.body);
    if (body.prompt === "fail") return new Response("bad prompt", { status: 400, statusText: "Bad Request" });
    if (body.prompt === "url") return new Response(JSON.stringify({ data: [{ url: "http://img/1.jpg" }] }));
    return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64"), revised_prompt: "a fine cat" }] }));
  }) as typeof fetch;
  const model = { id: "flux", provider: "sd", api: "openai-images", baseUrl: "http://sd/v1/" };
  const ok = await openaiImages(model, { input: [{ type: "text", text: "a cat" }] }, { apiKey: "k", fetch: fake, size: "512x512" });
  assert.equal(ok.stopReason, "stop");
  assert.equal(calls[0].url, "http://sd/v1/images/generations");
  assert.equal(calls[0].init.headers.Authorization, "Bearer k");
  assert.deepEqual(ok.output, [
    { type: "image", data: PNG.toString("base64"), mimeType: "image/png" },
    { type: "text", text: "a fine cat" },
  ]);
  const viaUrl = await openaiImages(model, { input: [{ type: "text", text: "url" }] }, { apiKey: "none", fetch: fake });
  assert.equal(calls[1].init.headers.Authorization, undefined);
  assert.deepEqual(viaUrl.output, [{ type: "image", data: JPG.toString("base64"), mimeType: "image/jpeg" }]);
  const bad = await openaiImages(model, { input: [{ type: "text", text: "fail" }] }, { fetch: fake });
  assert.equal(bad.stopReason, "error");
  assert.match(bad.errorMessage!, /^400 Bad Request: bad prompt/);
});

test("makeImages: the first image model that makes one, else what each did", async () => {
  const models = {
    getModelOfType: (_t: string, provider: string, id: string) => (provider === "sd" ? { provider, id } : undefined),
    generateImages: async (m: any) =>
      m.id === "broken"
        ? { output: [], stopReason: "error", errorMessage: "down" }
        : { output: [{ type: "image", data: "AA==", mimeType: "image/png" }], stopReason: "stop" },
  } as any;
  const made = await makeImages(models, ["or/x", "sd/broken", "sd/flux"], "a cat");
  assert.equal(made.model, "sd/flux");
  await assert.rejects(makeImages(models, ["or/x", "sd/broken"], "a cat"), /or\/x: not an image model pi knows; sd\/broken: down/);
  await assert.rejects(makeImages(models, [], "a cat"), /image_models/);
});

test("names, sizes and types", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ham-img-"));
  assert.equal(path.basename(imageFile(dir, "../../etc/My Cat!.png", "image/jpeg")), "My-Cat.jpg");
  fs.writeFileSync(path.join(dir, "cat.png"), "");
  assert.equal(path.basename(imageFile(dir, "cat", "image/png")), "cat-2.png");
  assert.equal(path.basename(imageFile(dir, "", "image/webp")), "image.webp");
  assert.deepEqual(splitRef("openrouter/black-forest-labs/flux.2-pro"), ["openrouter", "black-forest-labs/flux.2-pro"]);
  assert.equal(sizeOf(1000, 515), "1000x512");
  assert.equal(sizeOf(1000, undefined), undefined);
  assert.equal(sizeOf(100, 512), undefined);
  assert.equal(sniffType(JPG), "image/jpeg");
});
