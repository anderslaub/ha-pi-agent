/**
 * "Seen before": for types with `seen: true` (a news hamster, say), the links in a job's result are remembered per
 * type, and an item whose link was in earlier results gets "(seen N times before, first <date>)" after that link, so
 * the assistant knows it may be old news. An item is a block of lines between empty lines; its link is the first
 * URL in it (blocks without one, such as section names, are left alone). The mark goes on the link's line, not the
 * block's first one: a model that leaves out an empty line would otherwise get it on a section name. Done in code,
 * not by the model: the hamster needs no memory and nothing extra in its context.
 */
import fs from "node:fs";
import path from "node:path";

interface Entry {
  /** how many earlier results had it */
  n: number;
  first: number;
  last: number;
}

interface Store {
  links: Record<string, Entry>;
}

/** Links not seen for this long are forgotten (keeps the file small) */
export const FORGET_DAYS = 30;

const URL_RE = /https?:\/\/[^\s<>()\[\]"']+/;
const TRACKING = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|cmpid|at_medium|at_campaign)$/i;

/** The same article whatever the link's dressing: no scheme, www, fragment, tracking parameters or trailing slash */
export function linkKey(url: string): string {
  const raw = url.replace(/[.,;:!?]+$/, "");
  try {
    const u = new URL(raw);
    const params = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => a.localeCompare(b));
    const query = params.length ? `?${new URLSearchParams(params).toString()}` : "";
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${query}`;
  } catch {
    return raw.toLowerCase();
  }
}

function load(file: string): Store {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return s && typeof s.links === "object" ? s : { links: {} };
  } catch {
    return { links: {} };
  }
}

function save(file: string, s: Store): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, file);
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The result with seen items marked; the links counted in `file` (one per type) */
export function markSeen(result: string, file: string, now = Date.now()): string {
  const store = load(file);
  const cutoff = now - FORGET_DAYS * 86_400_000;
  for (const [k, e] of Object.entries(store.links)) if (e.last < cutoff) delete store.links[k];
  const counted = new Set<string>();
  // split on empty lines, keeping them
  const parts = result.split(/(\n[ \t]*\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const block = parts[i];
    const url = block.match(URL_RE)?.[0];
    if (!url) continue;
    const key = linkKey(url);
    if (counted.has(key)) continue;
    counted.add(key);
    const e = store.links[key];
    if (e && e.n > 0) {
      const at = block.indexOf(url);
      const eol = block.indexOf("\n", at);
      const end = eol < 0 ? block.length : eol;
      const note = ` (seen ${e.n === 1 ? "once" : `${e.n} times`} before, first ${day(e.first)})`;
      parts[i] = block.slice(0, end) + note + block.slice(end);
    }
    store.links[key] = { n: (e?.n ?? 0) + 1, first: e?.first ?? now, last: now };
  }
  save(file, store);
  return parts.join("");
}
