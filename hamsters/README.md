# pi-hamsters

Background helpers for [pi](https://pi.dev). The assistant hands a longer job to a hamster: a helper with its own
model, tools and prompt that works in the background and hands back a short result in an agreed form. The assistant
isn't blocked meanwhile and its context stays small.

## Hamster types

One Markdown file per type in `~/.pi/agent/hamsters/` (and `<project>/.pi/hamsters/`, which wins on a name). They
are your own setup, not part of this package: the examples here end in `.example.md` (never loaded); copy one
and drop `.example`.

```markdown
---
name: news                                                                 # default: the file name
description: >-                                                            # what it does and when to send it:
  Finds the latest news and returns the headlines. Send it for "what's new". #   the assistant picks by this
index: the day's headlines, or news on a subject                           # its line in the type index (default:
                                                                           #   the description's first sentence)
models: [ollama-cloud/gpt-oss:120b, llama-desk/qwen3-8b]                   # tried in order (no key, down, error)
thinking: low                                                              # optional
tools: [ollama_web_search, ollama_web_fetch]                               # its only tools
max_turns: 16                                                              # default 20
timeout_minutes: 6                                                         # default 10
concurrency: 2                                                             # of this type at once, default 2
seen: true                                                                 # mark links seen in earlier results
result: |                                                                  # the form of its final answer
  At most 8 headlines, one line each.
report: |                                                                  # the message the assistant gets
  [The news hamster is back (job {id})]
  {result}
  Read the few that matter most to whoever asked.
---
You are a news researcher ...   (the hamster's whole system prompt)
```

- **models**: any `provider/model` pi knows: its built-in providers, pi's llama.cpp provider, and providers in
  `~/.pi/agent/models.json` (Ollama Cloud, llama.cpp servers on other machines: see
  `docker/models.json.example`), with pi's credentials. The next one is tried only when one fails before doing
  anything. **An image model** here makes the hamster that image model: no session, no tools; the task is the
  image's subject and the prompt its style (`{task}` in the prompt puts the task there, otherwise the task comes
  first); the images are saved in its folder.
- **tools**: this package's own, pi's built-in tools by name (`read`, `write`, `bash`, ...), and `mcp`. No skills
  or your other extensions.
  - `ollama_web_search`, `ollama_web_fetch`: Ollama's web search API (`OLLAMA_API_KEY`; `OLLAMA_WEB_URL` for
    another address).
  - `make_image`: makes images with the type's `image_models` (tried in order) and saves them in the hamster's
    folder.
  - `ha_entities`, `ha_call`: Home Assistant, fast: `ha_entities(query, domain?)` finds entities by words of
    their name, id or area in one request (with state and area); `ha_call(domain, service, entity_ids, data?)`
    makes one service call on all of them and returns the states after it. The same call twice in one job is
    refused (no switching "to be sure"). Home Assistant is `HA_URL` + `HA_TOKEN`, or else the Home Assistant MCP
    server in pi's `mcp.json` (a server whose url ends in `/api/mcp`, with its `Authorization` header). For types
    like a quick switch: a search and a call, no shell, no files.
  - `home_index(kind?, query?, refresh?)`, `home_control(service, entity_ids, data?)`, `home_read(entity_ids)`:
    Home Assistant through its MCP server in pi's `mcp.json` (`HA_MCP_SERVER`: its name, else the server whose
    name or description says Home Assistant; tools used: `ha_eval_template`, `ha_call_service`, `ha_get_state`).
    `home_index` lists the areas with their lights, switches and sensors from `~/.pi/agent/hamster-cache/
    home-index.json`, built again with one template render when it is older than `HOME_INDEX_MAX_AGE_H` (24) hours,
    missing, or asked for (`refresh`). `home_control` names the entities that are unreachable afterwards.
  - `mcp`: the MCP servers in pi's `mcp.json` (Home Assistant's, for one), reached through pi's `codemode` and
    `tool_search`. Slower: prefer the `ha_*` tools for a single-purpose type.
- **image_models**: image models for `make_image`, as `provider/model`. pi has OpenRouter's built in
  (`openrouter/black-forest-labs/flux.2-klein-4b`, `openrouter/google/gemini-2.5-flash-image`, ...;
  `OPENROUTER_API_KEY`). Servers that speak the **OpenAI images API** (`POST /v1/images/generations`: OpenAI,
  Together, LiteLLM, LocalAI, stable-diffusion.cpp's server, ...) go in `models.json` as a provider of their own
  with `"api": "openai-images"` (see `docker/models.json.example`): pi's `models.json` only knows chat models, so
  this package registers such providers again as image models (for hamsters, and for the assistant's
  `codemode`).
- **report**: what the assistant is told when a job is done, with `{name}`, `{id}`, `{status}`, `{task}`,
  `{result}`, `{files}` filled in (a line whose placeholders are all empty is left out). Any other placeholder
  (`{room}`) is never filled: it is taken out, so no braces reach the chat, and the type file is listed with a
  warning (`hamster_supplies`, the log). Put such details in the result. Use the report to say what the assistant
  should do with the result ("read the headlines", "say the image is ready"), and keep it to that: the result is
  what enters the chat. Without one: `[Hamster <type>, job <id>: done]`, the result and the files (not the task:
  the conversation that sent it knows it). A job that failed or was stopped is always reported plainly, with why.
- **index**: one short line for the type index (below). Default: the description's first sentence.
- **seen**: `seen: true` marks repeats: the links in a job's result are remembered for the type (in
  `~/.pi/agent/hamster-seen/<type>.json`, forgotten after 30 days unseen), and an item whose link was in an
  earlier result gets `(seen 2 times before, first 2026-11-30)` after that link, so the assistant knows it may
  be old news. An item is a block of lines between empty lines, its link the first URL in it. Done by the
  package after the job, not by the model.
- **Its folder**: each job works in `<cwd>/hamster-work/<date>-<type>-<id>/` (its working directory). Files it
  makes there are listed with its result (paths relative to the assistant's working folder); an empty folder is
  removed.
- The hamster gets the date and time, its folder, and is told it works alone (it can't ask) and that its final
  message is its result, in the form `result` gives.

Examples in [examples/](examples): `home` (lights, switches and sensor readings through Home Assistant's MCP
server: a small model, `home_index` + `home_control` + `home_read`, five turns, a minute at most; it matches
"office" to the area "Ellie office" itself), `news` (headlines), `nerd` (researches a subject from several sources, writes
`report.md`, returns a TLDR with links), `artist` (images with `make_image`).

**Fast types.** A type for one small thing (lights, a scene, a reminder) is fast when it has a small model, only
the tools it needs (`home_index` + `home_control`, or `ha_entities` + `ha_call`: no shell, no file tools, no `mcp`), a low `max_turns` and
`timeout_minutes`, and a prompt that says "one search, one call, done".

## Tools for the assistant

- `hamster_send(type, task, again?)`: starts a job and returns its id at once. The **type index** (one short line
  per type) is in its prompt snippet, so it is in the system prompt and the assistant picks a type without
  looking for files; its description has the full descriptions. A job of the same type with nearly the same task
  that is still on its way (queued, running, or done with its result not yet delivered) is not sent again: the
  assistant is told which job has it (`again: true` sends it anyway).
- `hamster_check(id?)`: the running and recent jobs (with how long they have run), or one job with its result.
- `hamster_steer(id, note)`: a note for a job: a waiting one gets it with its task, a working one at once.
- `hamster_squash(id)`: stops a job.
- `hamster_supplies(provider?)`: for breeding new types: the folder for type files, the types there are (and
  files with errors), the chat and image models with credentials, the tools and MCP servers.

The package's skills (in `skills/`): `hamsters` tells the assistant when and how to use them; `hamster-breeding`
how to write a new type, or improve one, so a task it worked out the hard way is done right the next time. New
type files can be sent at once, without a restart.

At most `jobs.max_running` jobs run at once (all types together; default 4, see *Tuning*). Jobs are kept in `~/.pi/agent/hamsters-jobs.json` (the last
100 finished), each hamster's whole work as a pi session in `~/.pi/agent/hamster-sessions/`. A job still running
when pi stops is *lost*.

## When a job ends

Other extensions listen through `globalThis[Symbol.for("pi-hamsters")]`:

```ts
const hamsters = globalThis[Symbol.for("pi-hamsters")];
hamsters?.onFinished(async (job): Promise<boolean> => {
  // job: { id, type, task, status: "done" | "failed" | "cancelled" | "lost", result?, error?, files?, notes?,
  //        model?, turns?, sessionFile?, origin: { sessionId?, sessionFile?, cwd? } }
  // hamsters.describe(job): the message for the assistant (the type's report)
  return true; // delivered (spoken, or handed to the conversation); false: not yet
});
```

The va-bridge (this repository) does this: the assistant is woken in the conversation that sent the job and says
the result. With no listener (a terminal pi), the result goes into the session that sent the job as a message,
which starts a turn.

**Delivery.** A listener answers whether the job's end was delivered. Only `true` marks the job `reported`;
`false` or a throw leaves it unreported: it is handed over again after 1, 5 and 15 minutes, and to the next
listener that registers (after a restart, for one). A listener that answers nothing (written before this) counts
as delivered. A job's end is never handed over twice at once. A job that ended unreported (lost when pi stopped,
or never delivered) longer ago than `jobs.lost_report_max_age_h` (default 2 h; a lost job counts from when it
started) is not reported any more: it gets `dropped` with why.

The rest of the API: `list()`, `get(id)`, `send(type, task, origin?)`, `cancel(id)`, `steer(id, note)`,
`types()`, `index()` (the type index), `similar(type, task)` (a job with nearly that task on its way),
`record(id)` and `tune(tuning)` (below), `onEvent(fn)` (the trace: `started`, each `step`, `done`).

**Trace.** `started` and `done` events carry `queued_ms` and `record`: the trace contract's `agent.job` fields
`{job, type, model, queued_ms, run_ms, status, reported}`. At `done`, `reported` is still false (the end is
handed over after it); `record(id)` gives the fields as they are now, e.g. after the listener delivered it.

## Tuning

`tune(tuning)` takes the conversation tuning (the payload's nested sections as sent, `{"jobs": {"max_running":
4, "lost_report_max_age_h": 2}}`, or dotted keys `"jobs.max_running"`), applies it at once (more places: waiting
jobs start) and keeps it in `~/.pi/agent/hamsters-tuning.json` for the next start, so lost jobs are judged by it
before anyone tunes again. Keys it doesn't own are ignored; a missing key means the default. It returns the
settings in effect.

| Key | Default | |
|---|---|---|
| `jobs.max_running` | 4 | jobs running at once, all types together |
| `jobs.lost_report_max_age_h` | 2 | a job that ended unreported longer ago than this is not reported |

## Tests

`npm test` in this folder (the end-to-end test runs a real pi session against a fake model server).
