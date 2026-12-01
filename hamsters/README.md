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
  Headlines:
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
  - `mcp`: the MCP servers in pi's `mcp.json` (Home Assistant's, for one), reached through pi's `codemode` and
    `tool_search`.
- **image_models**: image models for `make_image`, as `provider/model`. pi has OpenRouter's built in
  (`openrouter/black-forest-labs/flux.2-klein-4b`, `openrouter/google/gemini-2.5-flash-image`, ...;
  `OPENROUTER_API_KEY`). Servers that speak the **OpenAI images API** (`POST /v1/images/generations`: OpenAI,
  Together, LiteLLM, LocalAI, stable-diffusion.cpp's server, ...) go in `models.json` as a provider of their own
  with `"api": "openai-images"` (see `docker/models.json.example`): pi's `models.json` only knows chat models, so
  this package registers such providers again as image models (for hamsters, and for the assistant's
  `codemode`).
- **report**: what the assistant is told when a job is done, with `{name}`, `{id}`, `{status}`, `{task}`,
  `{result}`, `{files}` filled in (a line whose placeholders are all empty is left out). Use it to say what the
  assistant should do with the result ("read the headlines", "say the image is ready"). Without one: the type,
  task, result and files. A job that failed or was stopped is always reported plainly, with why.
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

Examples in [examples/](examples): `news` (headlines), `nerd` (researches a subject from several sources, writes
`report.md`, returns a TLDR with links), `artist` (images with `make_image`).

## Tools for the assistant

- `hamster_send(type, task)`: starts a job and returns its id at once. Its description lists the types.
- `hamster_check(id?)`: the running and recent jobs (with how long they have run), or one job with its result.
- `hamster_steer(id, note)`: a note for a job: a waiting one gets it with its task, a working one at once.
- `hamster_squash(id)`: stops a job.
- `hamster_supplies(provider?)`: for breeding new types: the folder for type files, the types there are (and
  files with errors), the chat and image models with credentials, the tools and MCP servers.

The package's skills (in `skills/`): `hamsters` tells the assistant when and how to use them; `hamster-breeding`
how to write a new type, or improve one, so a task it worked out the hard way is done right the next time. New
type files can be sent at once, without a restart.

At most 4 jobs run at once (all types together). Jobs are kept in `~/.pi/agent/hamsters-jobs.json` (the last
100 finished), each hamster's whole work as a pi session in `~/.pi/agent/hamster-sessions/`. A job still running
when pi stops is *lost*.

## When a job ends

Other extensions listen through `globalThis[Symbol.for("pi-hamsters")]`:

```ts
const hamsters = globalThis[Symbol.for("pi-hamsters")];
hamsters?.onFinished((job) => {
  // job: { id, type, task, status: "done" | "failed" | "cancelled" | "lost", result?, error?, files?, notes?,
  //        model?, turns?, sessionFile?, origin: { sessionId?, sessionFile?, cwd? } }
  // hamsters.describe(job): the message for the assistant (the type's report)
});
```

The va-bridge (this repository) does this: the assistant is woken in the conversation that sent the job and says
the result. With no listener (a terminal pi), the result goes into the session that sent the job as a message,
which starts a turn. Each job's end is handed over once (lost jobs to the first listener after a restart).

## Tests

`npm test` in this folder (the end-to-end test runs a real pi session against a fake model server).
