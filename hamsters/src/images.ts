/**
 * Images through pi's own models: image models are looked up in pi's model registry (OpenRouter's are built in;
 * others come from models.json, see below) and run with pi's credentials. A hamster either makes images with the
 * make_image tool (an LLM hamster with `image_models` in its type), or is an image model itself (its `models`
 * name one).
 *
 * The OpenAI images API (POST <baseUrl>/images/generations, the semi-standard spoken by OpenAI, Together, xAI,
 * LiteLLM, LocalAI, stable-diffusion.cpp's server, ...) is implemented here as the api "openai-images". pi's
 * models.json only knows chat models, so image models for it are written there as a provider of their own whose
 * api is "openai-images":
 *
 *   "local-images": { "baseUrl": "http://sd.lan:8080/v1", "api": "openai-images", "apiKey": "none",
 *                     "models": [{ "id": "flux-schnell" }] }
 *
 * and this package registers that provider again as image models (registerImageProviders), in the hamsters' own
 * model runtime and in the assistant's sessions.
 */
import fs from "node:fs";
import path from "node:path";

export const OPENAI_IMAGES = "openai-images";

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/** What pi's image calls return (pi-ai's AssistantImages, the parts used here) */
export interface ImagesResult {
  api: string;
  provider: string;
  model: string;
  output: ({ type: "text"; text: string } | ImageBlock)[];
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  timestamp: number;
}

interface ImageModelLike {
  id: string;
  provider: string;
  api: string;
  baseUrl: string;
  headers?: Record<string, string>;
}

interface ImagesOptionsLike {
  apiKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** "1024x1024" */
  size?: string;
  n?: number;
  [k: string]: unknown;
}

/** The type of an image from its first bytes */
export function sniffType(bytes: Uint8Array): string {
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return "image/webp";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  return "image/png";
}

/** The OpenAI images API: POST <baseUrl>/images/generations, base64 (or URLs) back */
export async function openaiImages(
  model: ImageModelLike,
  context: { input: ({ type: string; text?: string } | ImageBlock)[] },
  options: ImagesOptionsLike = {},
): Promise<ImagesResult> {
  const out: ImagesResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "stop",
    timestamp: Date.now(),
  };
  const doFetch = options.fetch ?? fetch;
  try {
    const prompt = context.input
      .filter((c) => c.type === "text")
      .map((c) => (c as { text?: string }).text ?? "")
      .join("\n")
      .trim();
    if (!prompt) throw new Error("the image description is empty");
    const key = options.apiKey && options.apiKey !== "none" ? options.apiKey : undefined;
    const res = await doFetch(`${model.baseUrl.replace(/\/+$/, "")}/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...model.headers,
        ...options.headers,
      },
      body: JSON.stringify({
        model: model.id,
        prompt,
        n: options.n ?? 1,
        ...(options.size ? { size: options.size } : {}),
        response_format: "b64_json",
      }),
      signal: options.signal,
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
    const data = (JSON.parse(body) as { data?: { b64_json?: string; url?: string; revised_prompt?: string }[] }).data ?? [];
    for (const d of data) {
      let bytes: Uint8Array | undefined;
      if (d.b64_json) bytes = Buffer.from(d.b64_json, "base64");
      else if (d.url?.startsWith("data:")) bytes = Buffer.from(d.url.replace(/^data:[^,]*,/, ""), "base64");
      else if (d.url) {
        const img = await doFetch(d.url, { signal: options.signal });
        if (!img.ok) throw new Error(`the image at ${d.url} couldn't be fetched (${img.status})`);
        bytes = new Uint8Array(await img.arrayBuffer());
      }
      if (!bytes?.length) continue;
      out.output.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: sniffType(bytes) });
      if (d.revised_prompt) out.output.push({ type: "text", text: d.revised_prompt });
    }
    if (!out.output.some((o) => o.type === "image")) throw new Error("no image came back");
  } catch (err) {
    out.stopReason = options.signal?.aborted ? "aborted" : "error";
    out.errorMessage = (err as Error).message;
  }
  return out;
}

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * The image providers in models.json: providers whose api is "openai-images" (each model may override it), as
 * pi provider registrations of image models. Mixed providers can't be: image models need a provider of their own.
 */
export function imageProviders(modelsPath: string): [string, Record<string, unknown>][] {
  let json: { providers?: Record<string, any> };
  try {
    json = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
  } catch {
    return [];
  }
  const out: [string, Record<string, unknown>][] = [];
  for (const [id, p] of Object.entries(json.providers ?? {})) {
    const models: any[] = Array.isArray(p?.models) ? p.models : [];
    const isImage = (m: any) => (m?.api ?? p?.api) === OPENAI_IMAGES || m?.type === "image";
    if (!models.length || !models.every(isImage)) continue;
    out.push([
      id,
      {
        baseUrl: p.baseUrl,
        ...(p.apiKey ? { apiKey: p.apiKey } : {}),
        ...(p.headers ? { headers: p.headers } : {}),
        api: OPENAI_IMAGES,
        models: models.map((m) => ({
          id: String(m.id),
          name: String(m.name ?? m.id),
          type: "image",
          api: OPENAI_IMAGES,
          ...(m.baseUrl ? { baseUrl: m.baseUrl } : {}),
          input: m.input ?? ["text"],
          output: ["image"],
          cost: { ...ZERO, ...m.cost },
        })),
        images: { [OPENAI_IMAGES]: { generateImages: openaiImages } },
      },
    ]);
  }
  return out;
}

/** Registers the image providers of models.json (in a ModelRuntime, or through an extension's pi) */
export function registerImageProviders(
  target: { registerProvider(id: string, config: any): void },
  modelsPath: string,
  onError: (msg: string) => void = () => undefined,
): string[] {
  const done: string[] = [];
  for (const [id, config] of imageProviders(modelsPath)) {
    try {
      target.registerProvider(id, config);
      done.push(id);
    } catch (err) {
      onError(`image provider ${id}: ${(err as Error).message}`);
    }
  }
  return done;
}

/** What makes images: pi's ModelRuntime (or ModelRegistry) */
export interface ImageModels {
  getModelOfType(type: "image", provider: string, id: string): any;
  generateImages(model: any, context: any, options?: any): Promise<ImagesResult>;
}

/** "provider/model": the provider is up to the first slash */
export function splitRef(ref: string): [string, string] {
  const i = ref.indexOf("/");
  return i > 0 ? [ref.slice(0, i), ref.slice(i + 1)] : ["", ref];
}

/** The image model a ref names, if it is one */
export function findImageModel(models: ImageModels, ref: string): any {
  const [provider, id] = splitRef(ref.trim());
  return provider ? models.getModelOfType("image", provider, id) : undefined;
}

export interface Made {
  images: ImageBlock[];
  text: string;
  model: string;
}

/** Images from the first of these models that makes some; an error says what each one did */
export async function makeImages(
  models: ImageModels,
  refs: string[],
  prompt: string,
  opts: { size?: string; signal?: AbortSignal } = {},
): Promise<Made> {
  if (!refs.length) throw new Error("no image models are set for this (image_models in the hamster's type)");
  const failures: string[] = [];
  for (const ref of refs) {
    const model = findImageModel(models, ref);
    if (!model) {
      failures.push(`${ref}: not an image model pi knows`);
      continue;
    }
    const r = await models.generateImages(
      model,
      { input: [{ type: "text", text: prompt }] },
      { signal: opts.signal, ...(opts.size ? { size: opts.size } : {}) },
    );
    if (r.stopReason === "aborted" || opts.signal?.aborted) throw new Error("stopped");
    const images = r.output.filter((o): o is ImageBlock => o.type === "image");
    if (r.stopReason === "stop" && images.length) {
      const text = r.output
        .filter((o) => o.type === "text")
        .map((o) => (o as { text: string }).text)
        .join("\n")
        .trim();
      return { images, text, model: ref };
    }
    failures.push(`${ref}: ${r.errorMessage || "no image came back"}`);
  }
  throw new Error(failures.join("; "));
}

const EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

/** A safe file name in the folder, with the image's own extension, not overwriting another file */
export function imageFile(folder: string, wanted: string | undefined, type: string): string {
  const ext = EXT[type] ?? ".png";
  const stem =
    path
      .basename(String(wanted || "image"))
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[^\w.-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "image";
  let file = path.join(folder, stem + ext);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(folder, `${stem}-${i}${ext}`);
  return file;
}

/** Saves the images in the folder; their paths */
export function saveImages(folder: string, name: string | undefined, images: ImageBlock[]): string[] {
  fs.mkdirSync(folder, { recursive: true });
  return images.map((img) => {
    const file = imageFile(folder, name, img.mimeType);
    fs.writeFileSync(file, Buffer.from(img.data, "base64"));
    return file;
  });
}

/** "1024x1024" from a width and height (256-2048, multiples of 8); none when not both are usable */
export function sizeOf(width: unknown, height: unknown): string | undefined {
  const one = (v: unknown) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 256 && n <= 2048 ? n - (n % 8) : undefined;
  };
  const w = one(width);
  const h = one(height);
  return w && h ? `${w}x${h}` : undefined;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** The make_image tool for one job: its type's image models, files in its folder */
export function imageTool(models: ImageModels, refs: string[], folder: string) {
  return {
    name: "make_image",
    label: "Make an image",
    description:
      "Make an image from a description and save it in your folder. Describe it fully in English: subject, " +
      "style, light, composition. Returns the saved file's path.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The description of the image" },
        file: { type: "string", description: "A short file name for it (without folder), e.g. cat-in-the-sun" },
        width: { type: "number", description: "Width in pixels (256-2048), with height; default the model's" },
        height: { type: "number", description: "Height in pixels (256-2048), with width" },
      },
      required: ["prompt"],
    } as any,
    execute: async (
      _id: string,
      params: { prompt: string; file?: string; width?: number; height?: number },
      signal: AbortSignal | undefined,
    ) => {
      const prompt = String(params.prompt ?? "").trim();
      if (!prompt) return text("The description is empty.");
      try {
        const made = await makeImages(models, refs, prompt, { size: sizeOf(params.width, params.height), signal });
        const files = saveImages(folder, params.file, made.images);
        return text(`Saved: ${files.join(", ")} (by ${made.model})${made.text ? `\nThe model said: ${made.text}` : ""}`);
      } catch (err) {
        return text(`No image: ${(err as Error).message}`);
      }
    },
  };
}
