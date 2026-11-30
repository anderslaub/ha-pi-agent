# Hamsters and prompts from automations: plan and definition of done

The assistant (Kattio) hands longer jobs to helpers, which Kattio calls its hamsters: "get the latest news and read
me the headlines" goes to a news hamster, which searches and reads with its own model and tools and hands back a
short result in an agreed form. Kattio isn't blocked meanwhile, its context stays small, and when the hamster is
done Kattio is woken up in the conversation that asked and says the result (or a notification does, see the Kattio
notification plan in kattio-va/docs/notifications.md).

Kattio is also woken by **Home Assistant automations**: a "Run prompt" action (a text or a prompt file, *only if
idle*, *started by* a person or Kattio itself). A heartbeat, a summary of the day ("dreaming"), a check for stuck
hamsters, "the owner came home": each is an ordinary automation with whatever trigger fits. Scheduling stays in
Home Assistant; the bridge only runs prompts.

## Why a package of its own

pi has the building blocks (in-process sessions through its SDK, any number of model providers in `models.json`)
but no background helpers. Existing packages don't fit:

- `pi-subagents` (nicobailon): made for coding (scouts, reviewers, worktrees, a terminal fleet view), background runs
  in a separate process, long tool descriptions (costly for a local model).
- `@gotgenes/pi-subagents`: closest (in-process, agent types in Markdown, background runs, events), but a finished
  background agent starts a turn in the parent session, which the bridge never delivers, and background agents end
  with the parent session, which the bridge lets go of after a while.
- pi's own `subagent` example: a blocking tool, one pi process per job.

So: **`hamsters/`, a pi package in this repository**, usable in any pi (in a terminal pi a result comes back into the
session that sent the hamster), and the bridge uses its documented API to wake the assistant.

## The package

- **Hamsters are single-purpose helpers**, and the assistant's way of remembering how a task is done: it breeds
  a new type (writes its file) when it worked something out the hard way, and improves it after use.
- **Hamster types**: `~/.pi/agent/hamsters/<type>.md` (and `<cwd>/.pi/hamsters/`), Markdown with frontmatter: `name`,
  `description` (what it does and when to send it), `models` (tried in order; chat models, or an image model: then
  the hamster *is* that image model), `image_models` (for `make_image`), `thinking`, `tools`, `max_turns`,
  `timeout_minutes`, `concurrency`, `result` (the form of its final answer), `report` (the message the assistant gets
  when it is done, with `{result}`, `{files}`, ... filled in); the body is its system prompt. They are the user's own
  setup, kept out of source control: the package has examples only, as `*.example.md` (never loaded): `news`,
  `nerd` (research with sources, a report file, a TLDR with links), `artist` (images).
- **Runner** (one per process): each job is its own pi session (SDK, no user extensions, only the type's tools and
  model) working in its own folder `<cwd>/hamster-work/<date>-<type>-<id>/`; files it makes are listed with the
  result. Limits per type; at most 4 jobs at once. Jobs are kept in `~/.pi/agent/hamsters-jobs.json`; one running
  when the process stops is *lost*.
- **Tools for the assistant**: `hamster_send(type, task)`, `hamster_check(id?)`, `hamster_steer(id, note)` (a note to
  a waiting or working hamster), `hamster_squash(id)`, `hamster_supplies(provider?)` (for breeding: the folder,
  the types and broken files, the chat and image models with credentials, tools, MCP servers). The package's
  **skills** `hamsters` (when and how to send them) and `hamster-breeding` (how to write and improve a type) keep
  the tool descriptions short.
- **Tools hamsters can use**: `ollama_web_search`, `ollama_web_fetch` (Ollama's web search API, `OLLAMA_API_KEY`),
  `make_image`, pi's built-in ones (`read`, `write`, ...), and `mcp`: pi's MCP servers (Home Assistant) through
  `codemode` and `tool_search`. Later: music and video.
- **Models are pi's**: chat and image models come from pi's model registry with pi's credentials (`models.json`,
  `auth.json`, environment). pi has OpenRouter's image models built in; servers speaking the **OpenAI images API**
  (`/v1/images/generations`) are implemented in the package (api `openai-images`) and written in `models.json` as
  a provider of their own, which the package registers again as image models (pi's `models.json` only knows chat
  models).
- **When a job ends**: listeners registered through `globalThis[Symbol.for("pi-hamsters")]` hear of it
  (`onFinished`; `describe(job)` gives the type's report). Without listeners (a terminal pi), the result goes into
  the sending session as a message that starts a turn.

## In the bridge

- **Waking the assistant**: on a finished job, the bridge gives the assistant a turn in the conversation that sent
  it (resumed from disk if let go) with the type's report, and publishes a `notice` of kind `hamster` with the
  answer (spoken `text`, and the written `display` with links when it differs).
- **Prompts from outside**: `POST /v1/prompt {text | file, only_if_idle, person, title, data}` runs the prompt in a new
  conversation (`pi-run-...`) in the background and answers at once; the assistant's answer is a `notice` of kind
  `prompt` (nothing for `[quiet]`). Prompt files are in the assistant's working folder (or its `prompts/`), so the
  assistant can edit them. The bridge's **skill `speaking-up`** explains notices, messages and these prompts to the
  assistant.
- **Pi Agent integration**: the action `pi_agent.run_prompt` (generic); Kattio adds `kattio.run_prompt` with
  *Started by* (a person, or Kattio itself: the owner gets the answer).
- Docker: the image has the package with its dependencies and both skills; compose and `.env.example` pass
  `OLLAMA_API_KEY`, `OPENROUTER_API_KEY`; `models.json` example for Ollama Cloud, a llama.cpp server elsewhere and
  an OpenAI-images server.

## Definition of done

- [x] **H1 Package**: type files (name, description, models, tools, limits, result, report; `.example.md` skipped;
      errors reported, not thrown); runner with per-type concurrency, turn limit, timeout, model fallback, a folder
      per job and its files, notes (steering), squash; job store with *lost* jobs; tools `hamster_send`,
      `hamster_check`, `hamster_steer`, `hamster_squash`; `onFinished` and `describe`; terminal fallback; skill
      `hamsters`. Tests with fake models, incl. end-to-end pi sessions (a web search hamster with model fallback, an
      image hamster whose file lands in its folder and is named in the report).
- [x] **H2 Tools and examples**: `ollama_web_search`, `ollama_web_fetch` with clear errors without a key; tests with
      fakes. Examples `news`, `nerd`, `artist` as `*.example.md`.
- [x] **H5 Images through pi**: `make_image` and image-model hamsters use pi's image models (fallback through the
      list); the OpenAI images API from `models.json` providers (`"api": "openai-images"`), also for the
      assistant's codemode. No Hugging Face client. Tested: an artist hamster (tool) and a sketch hamster (image
      model) against a fake images server, through pi's runtime with the provider's key and the size asked for.
- [x] **H6 Breeding and MCP**: tools keep working with no types yet; new type files can be sent without a restart;
      `hamster_supplies`; skill `hamster-breeding`. A type with `tools: [mcp]` reaches pi's MCP servers through
      codemode (tested with a fake MCP server). Sessions end with `session_shutdown`, so MCP connections close
      (also the bridge's own conversations).
- [x] **H3 Bridge wake-up**: a finished job leads to one assistant turn in the sending conversation and one notice of
      kind `hamster` (spoken and written text). Tested with a real bridge and pi session against a fake model.
- [x] **H4 Prompts from automations** (replaces the bridge's own heartbeat): `POST /v1/prompt` (text or file, only if
      idle, for a person or itself, `data` for `{name}` placeholders and details), `[quiet]` publishes nothing, otherwise one notice of kind `prompt`; actions
      `pi_agent.run_prompt` and `kattio.run_prompt`; skill `speaking-up`. Tested (bridge with a fake model, both
      integrations).
- [x] **H7 Trace and timing**: every job emits `started`, a `step` for each thing in between (task and system
      prompt, model answers with time, tokens and cost, tool calls with arguments, result and time, notes, squash, a
      model that failed, images) and `done` (status, times, turns, tokens, cost, result, session file), all with the
      job id. The bridge logs one timestamped line each and puts them on `/v1/events` (steps only for
      `?detail=1`, not kept); the integration fires `pi_agent_hamster_started` / `_done` always and
      `pi_agent_hamster_step` with debug on, logs them and shows them in the logbook. The bridge also logs every
      turn, background task and prompt run with its timing. Tested (runner, a real pi session, bridge, integration).
- [ ] **Docker and docs** (written; deploy pending): image, compose, `.env.example`, `models.json` example, READMEs;
      deployed on minifoo.
- [ ] **Live**: "Kattio, get the latest news and read me the headlines" on a box: Kattio says it sent a hamster and
      stays free to talk; a minute or two later it reads the headlines (or they arrive as a notification). An
      artist hamster's image and a nerd's report land in `hamster-work/`. A heartbeat automation with
      `HEARTBEAT.md` reaches the owner, or stays quiet. Kattio breeds a lights hamster after switching lights the hard way, and it works the next
      time. Needs `OLLAMA_API_KEY` (and `OPENROUTER_API_KEY` or an images server for images).
