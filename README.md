# Pi Agent for Home Assistant

Use [pi](https://pi.dev), the coding agent harness, as a Home Assistant **conversation agent**. Pi runs on
your own machine with your own setup: model, `AGENTS.md`, skills, extensions and packages (web search,
memory, sub-agents and so on). You can talk to it from any Assist voice satellite or from the Assist chat.

It's meant for a second voice pipeline next to Home Assistant's own intent pipeline. Quick commands
("turn off the kitchen light") go to HA's intents. Long conversations, research, knowledge questions and
coding tasks go to pi.

```
 voice satellite ──► HA Assist pipeline ──► Pi Agent (conversation entity)
                                                │  HTTP, streaming NDJSON
                                                ▼
                     va-bridge: a pi extension (/va-bridge) or a headless service ──► pi sessions
```

The repository is two things at once: a HACS integration (`custom_components/pi_agent`) and a pi package
(va-bridge, in `bridge/`). Pi is the assistant's brain; the voice, if any, is HA's STT and TTS.

## Features

- **Real pi sessions.** Each conversation is a normal pi session saved to disk, so you can resume it at
  the keyboard with `pi -r`. A conversation that comes back later (a client continuing an old conversation id,
  even after a bridge restart) continues in its saved session, for as long as the session is kept
  (`PI_BRIDGE_CONVERSATION_KEEP_DAYS`).
- **Streaming.** Spoken text streams into Home Assistant as it's generated, so streaming TTS starts
  talking right away. Tool use shows up as "thinking" in the Assist debug view and isn't spoken.
- **Speech-friendly.** Pi is told it's speaking. Markdown, code blocks, tables and URLs are stripped
  before the text reaches TTS.
- **Long tasks run in the background.** If pi is still working after the *reply budget*
  (default 15 s) while a tool works (a search, a script; a model that is only slow to start or still talking
  gets three times the budget):
  1. The satellite says "I'm on it. I'll let you know when it's done."
  2. Pi keeps working.
  3. The final answer is **announced on the same satellite** when it's ready. With no satellite, it
     becomes a persistent notification.
  4. A `pi_agent_task_finished` event fires for automations.
- **Multi-turn, always.** Voice devices listen again after every answer; the conversation ends when the person
  wants it to (judged, not matched on words), says nothing, or taps.
- **One conversation thread across wake words and notices.** A wake word soon after the last request, or a reply
  to something the assistant said by itself, continues the same pi session (see *Conversation threads*).
- **Conversation memory, your choice:**
  - a pi session per conversation thread, or
  - one ongoing session per device that resets after a quiet period ("what did we talk about
    this morning?").
- **Busy handling.** Talk to it while a background task is running and your request is queued as a
  follow-up.
- **It speaks up by itself.** Wake-ups it sets, results of hamsters (background helpers with their own model and
  tools, [pi-hamsters](hamsters/README.md)), prompts run by Home Assistant automations (a heartbeat, a summary of the day: the `pi_agent.run_prompt` action), and messages passed on to someone ("tell Jonas
  ..."): all come as `pi_agent_notice` events, with who and which conversation, for delivery to the right person.

## Install

### 1. The bridge (a pi package, on the machine where pi is installed)

```sh
pi install git:github.com/anderslaub/ha-pi-agent
```

Then, in pi:

```
/va-bridge setup          creates ~/.pi/agent/va-bridge.json with a token and shows what to enter in HA
/va-bridge start          starts the bridge inside this pi (the footer shows "va-bridge :8787")
/va-bridge autostart on   start it whenever an interactive pi starts
/va-bridge prompt         write the system prompt to ~/.pi/agent/va-bridge/SYSTEM.md for editing
/va-bridge                status: URL, working directory, model, sessions, prompt file
```

Assistant sessions run in that pi process next to your own session, as separate pi sessions in their own
working directory (default `~/pi-va`). The bridge stops when that pi exits. If several pi instances have
autostart on, the first one serves and the others leave it alone.

**Always on, without an interactive pi:** run the same bridge headless as a service:
`node ~/.pi/agent/git/github.com/anderslaub/ha-pi-agent/bridge/src/cli.ts` (Node.js 24+). For a systemd user
unit, see `bridge/systemd/pi-va-bridge.service`. It uses the same settings file.

### 1b. Or: Docker

`docker/` has a Dockerfile, which installs pi and the va-bridge package, and a `compose.yaml`:

```sh
cd docker
cp .env.example .env      # PI_BRIDGE_TOKEN, model, provider key, PUID/PGID, WORKSPACE
cp SYSTEM.md.example SYSTEM.md   # the assistant's system prompt
docker compose up -d --build
```

- **Settings** come from environment variables (`PI_BRIDGE_*`, see below). Everything in `.env` is passed to
  the container, so put provider keys such as `ANTHROPIC_API_KEY` there. Keys from your shell are not passed
  through. Changes to `.env` apply with `docker compose up -d` (a restart does not re-read it).
- **pi inside the container:** `docker compose exec va-bridge pi` (or `docker exec -it pi-va-bridge pi`; the
  `-it` is needed for the interactive UI). It always runs as the container's user. Use it to `/login` to a
  provider, and `/model` to pick the default model; both are kept in `docker/pi-home` (see *pi's state*). A shell:
  `docker compose exec -u node va-bridge bash`.
- **Model:** `PI_BRIDGE_MODEL` in `.env` (e.g. `anthropic/claude-sonnet-5-5`; list them with
  `docker compose exec va-bridge pi --list-models`), else the default picked with `/model`. The log and
  `/v1/health` show which model is used, and warn when pi has no usable model yet.
- **Local llama.cpp** (router mode): set `LLAMA_BASE_URL` (and `LLAMA_API_KEY` if the router has one) in
  `.env`. For a router on the Docker host use `http://host.docker.internal:<port>`, since `localhost` is the
  container itself, and make sure the router listens on an address the container can reach, not only
  127.0.0.1. Pick a model with `PI_BRIDGE_MODEL=llama.cpp/<model id>`. Only models the router has loaded
  (or can autoload) are listed.
- **Router not reachable** (`ConnectTimeoutError` to `host.docker.internal`): a timeout usually means the
  host's firewall drops traffic from Docker networks (ufw, firewalld). Allow the router's port from them,
  e.g. `sudo ufw allow from 172.16.0.0/12 to any port <port> proto tcp`. Or put the container on the host's
  network and use `LLAMA_BASE_URL=http://127.0.0.1:<port>`; the bridge is then on the host's port 8787:
  `compose.override.yaml` with `services: {va-bridge: {network_mode: host, ports: !reset [], extra_hosts: !reset []}}`. A refused
  connection instead means the router only listens on 127.0.0.1. Test from inside the container:
  `docker compose exec va-bridge curl -sv -m 5 http://host.docker.internal:<port>/health`.
- **Is it up?** `curl -H "Authorization: Bearer $PI_BRIDGE_TOKEN" http://localhost:8787/v1/health`, and
  `docker compose logs -f` for what it is doing. `PI_BRIDGE_PORT` in `.env` is the port on the host.
- **Working folder:** `WORKSPACE` (default `docker/workspace`) is mounted as `/workspace`.
- **System prompt:** `docker/SYSTEM.md` (yours, git-ignored) is mounted read-only as the assistant's prompt,
  `/workspace/.pi/va-bridge/SYSTEM.md`. It is read for every new conversation, so edits apply without a
  restart. Some editors save by replacing the file, which a running container does not see; then run
  `docker compose restart`. Compose refuses to start until the file exists.
- **Local compose changes** (ports, extra volumes) go in `docker/compose.override.yaml` (git-ignored); docker
  compose merges it automatically.
- **pi's state** (logins, settings, packages, sessions, the assistant's memory): `PI_HOME` (default
  `docker/pi-home`, git-ignored) is mounted as `/home/node/.pi`. It holds secrets (`agent/auth.json`): keep the
  folder private. **Upgrading from the `pi-agent` volume** (older setups): copy it over before the update, or the
  assistant starts without its memory, logins and sessions:
  `docker compose stop && docker run --rm -v docker_pi-agent:/from -v "$PWD/pi-home:/to" --entrypoint cp pi-va-bridge -a /from/. /to/`
  (`docker volume ls` shows the volume's name), then `git pull` and `docker compose up -d --build`.
- **Hamster types:** `HAMSTERS` (default `docker/hamsters`, git-ignored) is mounted as pi's hamster folder
  (`~/.pi/agent/hamsters`), so your types and the ones the assistant breeds are plain files on the host. On the
  first start it gets the examples (news, nerd, artist) when it is empty.
- **Packages:** `PI_PACKAGES="npm:pi-web-access …"` installs extra pi packages on first start. npm 12 skips
  install scripts (postinstall) of packages it is not told to trust: those in `PI_PACKAGES` are trusted, and
  `PI_ALLOW_SCRIPTS` (comma separated) adds others, such as dependencies that need a build step.
- **Ownership:** the container runs as your host user (`PUID`/`PGID`), so files it writes are yours.
- **Updates:** the image uses the latest pi, npm and Debian updates at build time, not pinned versions.
  Docker caches those layers, so to update run `docker compose build --pull --no-cache && docker compose up -d`.
  To pin pi, set `PI_VERSION=0.85.1` (for example) in `.env`.

### 2. The integration

**HACS:** [![Open in HACS](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=anderslaub&repository=ha-pi-agent&category=integration)

Or by hand: HACS → ⋮ → *Custom repositories* → `https://github.com/anderslaub/ha-pi-agent`, type
*Integration* → *Add*. Then open **Pi Agent** in HACS, *Download*, and restart Home Assistant.

**Manual:** copy `custom_components/pi_agent` into `<config>/custom_components/` and restart.

Then go to **Settings → Devices & services → Add integration → Pi Agent**
([![Add integration](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=pi_agent))
and enter the bridge URL
(e.g. `http://192.168.1.20:8787`) and the token.

### 3. A second wake word for pi

1. Create an assistant under **Settings → Voice assistants** that uses **Pi Agent** as the
   conversation agent.
2. Voice satellites that support two wake words show **Wake word 2** and **Assistant 2** settings.
   Examples are ESPHome devices with two non-internal microWakeWord models, such as Voice PE.
3. Point wake word 2 at, say, "Okay Nabu", and assistant 2 at the pi assistant.

Home Assistant then runs the pi pipeline only when that wake word is heard.

## Options

| Option | Default | |
|---|---|---|
| Extra instructions | – | Given to pi with the first message of each conversation; templates allowed |
| Reply budget | 15 s | After this long, the task continues in the background (while a tool works; a model that is only slow gets three times as long). The shared tuning's `answer.budget_s` takes precedence |
| Conversation memory | per conversation | Or one ongoing session per device |
| Start a fresh session after | 4 h | Per-device mode only |
| Announce what the assistant says by itself | automatic | Results of long tasks, wake-ups, hamsters, prompts run by automations and messages: spoken in the voice of the assistant that uses pi (with `start_conversation`, listening, when the notice expects an answer), or a persistent notification. *Automatic*: only while no integration that delivers the notices itself (Kattio) is loaded, so nothing is said twice. *Never* = only the events (`pi_agent_notice`, ...). Older entries with "on" count as automatic |
| Debug mode | off | Logs every text to and from pi (heard, replies, tool calls, background results) in the HA log and the logbook, and every step of a hamster's run (see *Tracing hamsters*) |
| Background / busy / failed messages | English | Change them if your assistant speaks another language. In the failed message, `{error}` is replaced by the reason |
| Working directory | bridge default | Where pi starts (its project `AGENTS.md`, `.pi/` apply) |
| Ignore background speech after a false wake-up | on | The noise filter, see below |

### Noise filter (TV, radio)

Wake words also fire on the TV. The assistant would then answer whatever the TV said and wait for a reply.
With the noise filter, the first text of a conversation from a voice device (and only that: follow-ups of a
real conversation and typed chats are not checked) is first judged by a classifier: was it meant for the
assistant? If not, pi never sees it. The chat model (thinking off) chooses: one short offhand remark about what
it heard, or nothing at all; either way the device listens a few seconds more. If what it hears then is
background speech again (or "no, that was the TV"), or nothing, the conversation ends without a word. A real
answer ("yes, turn on the light", or just "hey") goes to pi with what came before. When in doubt the text counts
as meant for the assistant, and when the check fails the turn goes through.

With speaker recognition (voice labels) the voice counts too: a voice the assistant knows by name is let through
without a check; an unknown voice (often the TV) answering the remark must sound clearly meant for the assistant
(`PI_BRIDGE_SCREEN_UNKNOWN_THRESHOLD`). Later in a conversation, pi itself decides when an unknown voice was not
talking to it: it calls the `not_for_me` tool (a remark, or none) instead of answering, and the same short
listening follows.

What is playing helps too: with every voice request the integration says which media players are playing (or
on), with their title, app or channel, and both the check and pi get that line ("Living room TV is playing:
Markets, in YouTube."). By default every media player counts except the voice device's own, and only what is
playing is sent. Choose the entities in the assistant's options ("Media players that may be what was heard"; a TV
that is no media player in Home Assistant: its remote or plug) and "nothing is on" counts as well: then an unknown
voice is more likely a person, and the stricter bar for unknown voices is not used.

The filter is optional: it needs a classifier. That is TypeSafe's Jev when a TypeSafe API key is set
(`TYPESAFE_API_KEY`: fast and cheap, but the heard text goes to api.typesafe.ai), or any classifier model in
`PI_BRIDGE_SCREEN_MODEL`, e.g. the chat model on llama.cpp read out as a classifier (`llama.cpp/<model id>`,
about 0.8 s per check with a 35B-A3B model on a Radeon 890M), or `text` to have the chat model answer in text.
Without any of these, nothing is screened.

The filter needs to know where a conversation starts: an ESPHome satellite should start a new conversation per
wake word (`id(va).reset_conversation_id();` before `voice_assistant.start`). A device with its own
continuous-conversation mode can define a `pi_agent_dismiss` action (no variables), called when the
conversation ends quietly, to end that mode too. To listen again after saying nothing, a device defines a `pi_agent_listen` action (no
variables): it starts listening once more in the same conversation when the current run has ended (an empty
reply ends a Home Assistant pipeline run for good). Without it, staying quiet ends the conversation.

### Sense of time, short-term memory and wake-ups

Each new session starts with a short context block in front of the first message (later messages get the time):

```
The time is right now 07:42, it's Monday the 23/11 2026.

Background notes, for reference only. They are probably unrelated to what the user wants now: do not bring them
up and do not let them steer your answer, unless the user asks about them or a dated item is due (today, or just past).
Your last conversation was 9 hours ago, at 22:40 yesterday (Sunday 22/11).
In it you talked about: "Ellie, on assist_satellite.kattio_box_1, talked about her school concert ..." (this may be irrelevant now)
Earlier: "..."
Calendar notes:
- Thu 26/11, 19:00: Ellie's school concert
- Sat 28/11: Ellie goes to her mom's place for the weekend
```

When the last conversation was less than two hours ago, it is offered as recent talk the person may go on with
("Your most recent talk, which what the user says now may continue"), not as "probably unrelated".

The note (`short-term-memory.md` in the workspace) is rewritten by the chat model, thinking off, when a
conversation ends (the person ends it, it is dismissed as noise, or it has been quiet for
`memory.summary_after_min`). Only what is new since the last summary goes in, with who said it, and only
conversations someone talked in count (not a hamster's session or a prompt run nobody answered); it is never written
in the middle of an answer. It says who the assistant talked to and what about (with links or file
names for the details), one line condensing the conversations before, and a mini calendar. Past dates stay a few
days, so the assistant can ask how the concert went. Long-term facts belong in pi's own memory; this note is the
recent thread. The block is part of the message and not of the system prompt: in the model's prompt the system
prompt is followed by the tool list, and changing it would make llama.cpp process all of it again for every
session (about 8 s for 8,000 tokens on a Radeon 890M).

The note is written when the model is free: while someone waits for an answer it waits (up to three minutes), so
it never takes the model, and its cache, from them.

**What the assistant is waiting for** comes in front of every turn when something is on its way:
`[Waiting for: hamster news (job 1a2b3c4d, running 40 s): "..."; ...]`: this conversation's own work only (the
hamsters it sent that are out, or done with their report still on its way, and its own answer still working in the
background), so it never does a job again that a hamster is doing, or waits for one.

**Ending a spoken conversation** is judged, not matched on words: for every request from a voice device, the
bridge asks the noise filter's classifier (Jev) alongside the answer whether the person wants the conversation to
end ("thanks, that's all", "ok, go back to sleep", in any words and language; asking it to stop talking or wait
does not count). When it is sure (`conversation.end_p`, 0.8), the turn's `done` event has `end: true` and
`control: "end"`, and the conversation goes into the short-term memory: the integration lets the reply
play and stops the device listening (`continue_conversation` off, and the device's `conversation_control` action
with `end`, else its `pi_agent_end` action, or `pi_agent_dismiss` when it has none).

**Long-term memory is only added to.** With a memory package such as pi-memory, `memory_write` with mode
`overwrite` on the long-term memory, and writing or editing `memory/MEMORY.md` as a file, are refused (the model
is told to append a correction instead): one bad call would make it forget everything it knows about the home.

The assistant also gets tools to wake itself up (`wakeup_set`, `wakeup_list`, `wakeup_cancel`): at that time it
speaks up by itself on the voice device it was talking on, to remind someone or to ask how something went. It
uses them when asked, and may on its own. The bridge runs a short turn when one is due and publishes the reply;
the integration says it on the satellite, and when it ends with a question it starts a conversation so the answer
is heard (`assist_satellite.start_conversation`). Without a voice device it becomes a notification. Every wake-up
fires the `pi_agent_wakeup` event. Wake-ups are kept in `~/.pi/agent/va-bridge-wakeups.json`; one that was due
while the bridge was down is done up to 30 minutes late.

### Conversation threads

A *thread* is one conversation as the person experiences it. Home Assistant gives a voice device a new
`conversation_id` at every wake word and after 5 minutes without a request; the integration keeps a thread
(`t-<12 hex>`) per voice device and per conversation, and the pi session follows the thread
(`session_key = thread:<id>`), not Home Assistant's id:

- a request in a conversation the thread already had stays in it;
- a wake word on the same device within `conversation.rewake_continue_s` (120 s) of its last request continues
  its thread;
- a reply on a device within `conversation.notice_reply_s` (300 s) of a notice spoken there continues the
  notice's thread (also when another integration delivered it: it fires the `conversation_trace` event
  `{type: "notice", thread, satellite, route, listen, kind}`, which binds that satellite to the thread);
- a conversation opened from a notice (`open_conversation_id`) continues the notice's thread;
- otherwise a new thread starts. Threads are kept across restarts.

Every notice (`pi_agent_notice`) carries its `thread`, and `expects_answer` when the bridge decided it; a notice
that expects an answer is spoken with `assist_satellite.start_conversation`, so the box listens for the reply.

**Continuation.** When the voice device fires the `esphome.conversation_trace` event `box.continuation` (the
speaker went on right after the end of the turn), the next request from it within `turn.continue_window_s` +
10 s carries `continuation: true`: the bridge answers the earlier and the new words as one request.

**Control commands.** The bridge's final `done` event can carry `control`: `stop_speaking`, `resume_speaking`,
`listen` or `end` (what "stop" meant). The integration calls the device's ESPHome action
`conversation_control(command: string)` (commands `stop_speaking`, `resume_speaking`, `listen`, `end`, `dismiss`,
`working`, `ready`); a device without it gets the older `pi_agent_listen`, `pi_agent_end` / `pi_agent_dismiss`,
`pi_agent_working` actions where there is one. `end` (or the bridge's `end: true`) also turns
`continue_conversation` off, on every surface; `listen` turns it off only when the device listens by itself.

**Request fields** this integration adds to `POST /v1/turn`: `thread`, `session_key` = `thread:<id>`,
`continuation` (only when true), and `trace` = `{thread, conversation_id, satellite, box_session?, turn?,
tuning?}` (the ids that join the conversation trace).

**Tuning.** The values above come from the shared conversation tuning (`hass.data["conversation_tuning"]`, from
the Kattio integration's `conversation-tuning.yaml`; read on every use, so `conversation_tuning_updated` changes
apply at once), else their defaults: `conversation.rewake_continue_s` 120, `conversation.notice_reply_s` 300,
`conversation.noise_retry_s` 120, `turn.continue_window_s` 2, `answer.budget_s` (the option), `answer.task_check_s`
180.

**Trace events.** The integration fires `conversation_trace` bus events (`t`, `type`, `seq`, `source:
"pi_agent"`, `tuning`, and the ids it knows) for what it decides: `voice.thread` (`thread`, `new`, `why`: `new`,
`conversation`, `rewake` or `notice`, `session`), `voice.continuation` (`after_ms`), `voice.control` (`command`,
`action`, `sent`), `voice.after_answer` (`continue_conversation`, `why`, `control`) and `notice` (when it announces
a notice itself: `kind`, `route`, `thread`, `satellite`, `listen`).

### Notices, messages and prompts

Everything the assistant says by itself (a finished background task, a wake-up, a hamster's result, a prompt run by
an automation, a message passed on) also fires **`pi_agent_notice`**, in one form, for whatever delivers it (with *Announce* off,
only that):

| Field | |
|---|---|
| `kind` | `task`, `wakeup`, `hamster`, `prompt`, `message` |
| `text` | what the assistant says, fit to be spoken |
| `display` | the same as written (Markdown, links), when it differs: for pages and notifications |
| `conversation_id` | the conversation it belongs to (Home Assistant's id), if any |
| `open_conversation_id` | an id that continues the same pi session when sent back as `conversation_id` (Home Assistant replaces an expired ULID with a new conversation; this id is kept) |
| `satellite_id`, `device_id` | the voice device of that conversation |
| `person` | who the conversation was with: the Home Assistant user, else the voice known by name |
| `quiet_s` | seconds since the conversation's last request (someone there or not) |
| `to`, `from` | a message: who it is for, who asked |
| `title`, `prompt`, `started_by` | a prompt: its title, its text (not when it came from a file), `person` or `self` |
| `ref`, `note`, `success`, `session_id` | the wake-up's or job's id, the wake-up's note or hamster type, ... |

A wake-up continues the conversation it was set in (resumed from disk when the bridge let go of it).

**Messages passed on**: with the `send_message(to, message)` tool ("tell Jonas dinner is at six") the receiver gets
a new conversation (id `pi-msg-...`) that already knows what was passed on, from whom, and they can answer there.
The notice of kind `message` carries it; delivering it to that person is up to the receiver of the event (Kattio
does it). Off with `PI_BRIDGE_MESSAGES=0`.

**Hamsters**: with the [pi-hamsters](hamsters/README.md) package loaded (the Docker image has it), the assistant can
hand longer jobs to background helpers with their own model and tools. When one is done, the bridge gives the
assistant a turn in the conversation that sent it, and what it says comes as a notice of kind `hamster`.

**Prompts run by automations** (`pi_agent.run_prompt`): wake the assistant from Home Assistant with a prompt, in
a new conversation, in the background. A heartbeat is an automation with a time trigger; a summary of the day, a
check on stuck hamsters or "someone came home" (a motion sensor, a person's state) work the same way.

| Field | |
|---|---|
| `text` or `file` | the prompt, or a file in the assistant's working folder or its `prompts/` folder (`HEARTBEAT.md`, `dreaming` for `prompts/dreaming.md`): the assistant can keep it up to date itself |
| `only_if_idle` | skip it while a conversation is going on (a turn running, or a request in the last minute) |
| `person` | who it is for (a name); empty: the assistant started it itself |
| `title` | a short name (`Heartbeat`) for the conversation and the notification |
| `data` | values passed along (`who: "{{ trigger.to_state.name }}"`): each fills its `{name}` placeholder in the prompt; the rest are listed under it |

The action answers at once (`started`, `reason`: `busy`, `conversation_id`); the assistant's answer comes as a
notice of kind `prompt`. It may answer `[quiet]` to say nothing. The bridge's own skill `speaking-up` tells the
assistant how this works.

```yaml
# A heartbeat at 8, 12:30 and 18, when nobody is talking to the assistant
triggers:
  - trigger: time
    at: ["08:00:00", "12:30:00", "18:00:00"]
actions:
  - action: pi_agent.run_prompt
    data: { file: HEARTBEAT.md, title: Heartbeat, only_if_idle: true }
```

### Tracing hamsters, and timing in the logs

Every hamster job is traced from the moment it is sent until it is done or squashed, with its `job_id` on every
event:

| Event | When | Data |
|-------|------|------|
| `pi_agent_hamster_started` | always | `job_id`, `type`, `task`, `model`, `models`, `tools`, `waited_ms`, `conversation_id` / `session_key` of the conversation that sent it |
| `pi_agent_hamster_step` | debug on | `job_id`, `type`, `n`, `t_ms` (since it started), `kind`: `task` (with `system`), `assistant` (`text`, `thinking`, `tool_calls`, `model`, `ms`, `tokens_in`, `tokens_out`, `cost`, `stop`), `tool` (`name`, `args`, `result`, `failed`, `ms`), `note`, `squash`, `model_failed`, `images` |
| `pi_agent_hamster_done` | always | `job_id`, `type`, `status` (done, failed, cancelled, lost), `model`, `total_ms`, `run_ms`, `turns`, `steps`, `tokens_in`, `tokens_out`, `cost`, `result`, `error`, `files`, `session_file` |

"Debug on" is the *Debug mode* option or Home Assistant's *Enable debug logging* for the integration. All three
show in the logbook ("Hamster news: done after 41.2s (job 1a2b3c4d, 3 turns, ...)") and in the log
(`custom_components.pi_agent.hamsters`). Texts are cut at a few thousand characters; the whole run is in pi's session
file (`session_file`). The notice that follows (`pi_agent_notice`, kind `hamster`) has the job id as `ref`.

The bridge's log has a UTC timestamp on every line, and a line for each turn (`<session key>: turn done: total
3.10s, first text 1.20s, model 1: ...; tool ...`), background task (with its task id), prompt run (started, done in),
and hamster event (`hamster news#1a2b3c4d +3.2s tool ollama_web_search 0.8s: ...`): `docker logs -f pi-va-bridge`.

### Who is speaking (voice labels)

With a speech-to-text that labels who said what (`[Name] ` for a known voice, `[unknown voice <4 hex>] ` for one
that is not; [wygate](https://github.com/anderslaub/wygate)'s `stt_speakers` endpoints do), pi hears
`[Anders] tænd lyset [unknown voice 3f2a] og nu til vejret`. Without labels everything works as before.

- The voice that starts the turn is the speaker. Later stretches by voices nobody knows (TV, radio, background)
  are left out before pi or the noise filter sees them; known voices stay.
- When the speaker's voice is unknown, pi first asks who is speaking (once per voice per day; "a guest" is fine)
  and remembers the answer with `voice_learn`. From then on that person's words come labelled with their name,
  and the short-term memory knows who it talked to.
- In the middle of a conversation, an unknown voice that is the conversation's own speaker (it opened the
  conversation, or the request says `same_speaker: true`: the turn service attributes the words to them) gets no
  "maybe the TV / who is that?" note. `voice_learn` can name any voice id heard in this conversation, several at
  once ("3f2a, 8536"), and its result says exactly which were remembered and which were not.
- Tools (when `PI_BRIDGE_SPEAKER_ID_URL` points at the speaker recognition service): `voice_learn`,
  `voice_forget`, `voice_list`. The service needs `GET speakers`, `POST speakers/learn` `{voice, name}` and
  `POST speakers/forget` `{name}` (details in `bridge/src/voices.ts`).

Use the labelling endpoint only in pi's pipeline: Home Assistant's built-in intents cannot read labels (and with
"prefer handling commands locally" on, labelled commands go to pi instead of the local intents).

### Showing that pi is working (ESPHome satellites)

When a task continues in the background, the integration fires `pi_agent_task_started`, and later
`pi_agent_task_finished`. If the satellite is an ESPHome device whose firmware defines the API action
`conversation_control` (see *Conversation threads*), it is called with `working`, and with `ready` before the
result is announced; else, with an action `pi_agent_working` (one `bool` variable, `working`), that one with
`true` and `false`. The device can then show a "working" state instead of waiting for an
answer. Every 3 minutes (`answer.task_check_s`) the integration asks the bridge whether each task is still running; a task that
finished without its result arriving, or that the bridge no longer knows, is announced from there (the
failed message), so a satellite never stays in "working":

```yaml
api:
  actions:
    - action: pi_agent_working
      variables:
        working: bool
      then:
        - lambda: ESP_LOGI("pi", "working: %d", working);
```

The same way, a `pi_agent_loading` action (one `bool` variable, `loading`) is called on every ESPHome device
that defines it while the assistant starts up: the model is loading on the llama.cpp router, the bridge is
warming up, or the bridge cannot be reached. It is repeated every 10 s while loading, and called once with
`false` when the assistant is ready, so a device can show a "loading" state and end it by itself when the
refreshes stop.

### Bridge settings

`~/.pi/agent/va-bridge.json`, or the `PI_BRIDGE_*` environment variable (which wins):

| Key | Variable | Default | |
|---|---|---|---|
| `token` | `PI_BRIDGE_TOKEN` | made by `/va-bridge setup` | Shared secret (≥ 16 chars) |
| `host` / `port` | `PI_BRIDGE_HOST` / `PI_BRIDGE_PORT` | `0.0.0.0` / `8787` | Where to listen |
| `cwd` | `PI_BRIDGE_CWD` | `~/pi-va` | Working directory of assistant sessions |
| `model` | `PI_BRIDGE_MODEL` | pi default | e.g. `anthropic/claude-sonnet-5-5:low` or `llama.cpp/<model id>`; a fast model suits voice use |
| `thinking` | `PI_BRIDGE_THINKING` | pi default | `off`/`minimal`/`low`/… ; lower = faster replies |
| `tools` | `PI_BRIDGE_TOOLS` | pi default | List (or comma string) to restrict tools |
| `idleMinutes` | `PI_BRIDGE_IDLE_MINUTES` | 120 | Unload idle sessions from memory |
| `budgetSeconds` | `PI_BRIDGE_BUDGET_S` | 15 | Reply budget when HA sends none |
| `taskTimeoutMinutes` | `PI_BRIDGE_TASK_TIMEOUT_MIN` | 10 | A background task running longer is stopped and reported as failed |
| `warmup` | `PI_BRIDGE_WARMUP` | true | One throwaway turn at startup (same prompt and tools as the last real turn), so the model server has the long prompt cached before the first question |
| `screenModel` | `PI_BRIDGE_SCREEN_MODEL` | Jev with `TYPESAFE_API_KEY`, else no screening | Noise filter classifier, e.g. `typesafe/jev-latest` or `llama.cpp/<model id>`; `text` = the chat model answers in text |
| `screenThreshold` | `PI_BRIDGE_SCREEN_THRESHOLD` | 0.3 | Below this probability of "meant for the assistant" the text counts as background noise |
| `screenUnknownThreshold` | `PI_BRIDGE_SCREEN_UNKNOWN_THRESHOLD` | 0.8 | The same for an unknown voice answering the remark about background noise (most likely the TV again) |
| `timezone` | `PI_BRIDGE_TIMEZONE` | Home Assistant's | Time zone of the time line, the notes and wake-ups, e.g. `Europe/Copenhagen` (independent of the host's, which is often UTC) |
| `memory` | `PI_BRIDGE_MEMORY` | true | Short-term memory note and the time in front of messages |
| `memoryFile` | `PI_BRIDGE_MEMORY_FILE` | `<cwd>/short-term-memory.md` | Where the note is kept |
| `summaryAfterMinutes` | `PI_BRIDGE_SUMMARY_AFTER_MIN` | 1 | A conversation this long quiet is summarized into the note |
| `memoryKeepDays` | `PI_BRIDGE_MEMORY_KEEP_DAYS` | 3 | Past dates stay in the note's calendar this many days |
| `wakeups` | `PI_BRIDGE_WAKEUPS` | true | The wake-up tools |
| `speakerIdUrl` | `PI_BRIDGE_SPEAKER_ID_URL` | (none) | Base URL of the speaker recognition service: the voice tools |
| `speakerIdToken` | `PI_BRIDGE_SPEAKER_ID_TOKEN` | (none) | Bearer token for it, if it has one |
| `voiceAskAgainDays` | `PI_BRIDGE_VOICE_ASK_AGAIN_DAYS` | 30 | An unknown voice that was asked who it is (and did not say) is asked again after this many days. When it was asked is kept by the speaker recognition service (`POST speakers/asked`), so it survives restarts; the assistant is also told when it has heard a voice before |
| `messages` | `PI_BRIDGE_MESSAGES` | true | The `send_message` tool (messages passed on, see *Notices*) |
| `history` | `PI_BRIDGE_HISTORY` | true | Past conversations: the `conversation_search`, `conversation_read` and `conversation_delete` tools (delete only when asked, for good) |
| `conversationKeepDays` | `PI_BRIDGE_CONVERSATION_KEEP_DAYS` | 30 | Saved conversations (pi's session files) are deleted after this many days without a change; 0 keeps them |
| `autostart` | `PI_BRIDGE_AUTOSTART` | false | Start with interactive pi |
| `earlyAnswers` | `PI_BRIDGE_EARLY_ANSWERS` | false | Start answering before the speaker is done (`POST /v1/prepare`; tuning `answer.early`). Leave it off for a model server whose prompt cache suffers from answers thrown away: hybrid models such as Qwen3.5/3.6 on llama.cpp re-read the whole conversation after one |
| `refuseLocal` | `PI_BRIDGE_REFUSE_LOCAL` | false (on in the Docker setup) | Refuse requests from the bridge's own machine (its loopback and own addresses; `/v1/health` stays open). The assistant's shell commands run there and must never call the bridge themselves; the bridge also takes its token out of the environment those commands inherit. Leave it off when Home Assistant runs on the same machine |
| – | `HA_TOKEN` | – | Docker: a Home Assistant long-lived access token, for an MCP server entry in pi's `~/.pi/agent/mcp.json` (`"headers": {"Authorization": "Bearer ${HA_TOKEN}"}`), so the token stays out of prompts |

One conversation per person (`personSessions`, `activeSeconds`) is gone (bridge 0.11.0): the session follows the
voice layer's thread (`session_key = thread:<id>`); the person is only metadata.

**Conversation tuning.** The values that shape a conversation (timings, cutoffs) come from the conversation tuning
(kattio-va `docs/contracts/tuning.md`), pushed with `POST /v1/tuning` and kept in `~/.pi/agent/va-bridge-tuning.json`.
A key it does not set falls back to the setting above where there is one (`budgetSeconds` → `answer.budget_s`,
`taskTimeoutMinutes` → `answer.task_timeout_min`, `screenThreshold` → `conversation.meant_p`,
`screenUnknownThreshold` → `conversation.meant_unknown_retry_p`, `summaryAfterMinutes` → `memory.summary_after_min`,
`idleMinutes` → `memory.session_idle_min`, `memoryKeepDays` → `memory.note_keep_d`, `conversationKeepDays` →
`memory.conversations_keep_d`, `voiceAskAgainDays` → `voice.ask_again_d`, `earlyAnswers` → `answer.early`), else to
the contract's default. The bridge's keys: `interrupt.note_max_age_s`, `conversation.end_p`, `conversation.meant_p`,
`conversation.meant_unknown_retry_p`, `conversation.active_s`, `conversation.notice_expects_answer_p`,
`voice.ask_again_d`, `answer.*` (`budget_s`, `slow_factor`, `mid_sentence_s`, `task_timeout_min`, `abort_settle_ms`,
`abandoned_wait_s`, `empty_retries`, `speech_cps`, `early`, `early_keep_s`), `memory.*`, `jobs.report_wait_s`,
`jobs.wakeup_max_late_min`, `turn.continue_window_s`, `trace.text`, `trace.keep_d`. The `jobs` section also goes to the
hamsters runner. The bridge's trace (`agent.turn`, `agent.job`) is kept in `~/.pi/agent/va-bridge-trace/`.

### System prompt

The assistant gets its own system prompt, which **replaces** pi's default coding-agent prompt (and pi's own
`SYSTEM.md`, which is meant for your coding sessions). It is the first of these files that exists, otherwise a
built-in default (plain sentences that work spoken or as text, keep it short, no markdown):

1. `<bridge cwd>/.pi/va-bridge/SYSTEM.md`: only sessions in that working directory
2. `~/.pi/agent/va-bridge/SYSTEM.md`: all sessions of the bridge

`/va-bridge prompt` writes the built-in default to the second location as a starting point. Because these
files live in a `va-bridge/` folder, they never affect your normal pi sessions.

Everything pi adds around its base prompt stays: the list of available tools with their guidelines,
`APPEND_SYSTEM.md`, `AGENTS.md` context files, skills and the working directory. Nothing from a request goes
into the system prompt, so it is the same for every conversation and the model server keeps it cached: the
assistant's language, the *Extra instructions* from the HA options and an automation's `extra_system_prompt` go
into the context block in front of the conversation's first message, with the date and time. The bridge loads the working
directory's `.pi/` without asking about project trust, so only point it at folders you control. Files are
re-read for every new session, so no restart is needed.

## Security

**Anyone who can talk to your voice satellites can make pi run commands on the bridge host**, because
pi's default tools include `bash`, `edit` and `write`. Before you connect it:

- **Contain it:** run the bridge as a dedicated user or in a container (see pi's `containerization.md`).
- **Limit the tools** with `PI_BRIDGE_TOOLS` (e.g. `read,grep,find,ls` plus your web search tool), or
  limit what they can reach with a project `.pi/` config.
- **Protect the token:** keep it long and random, and the bridge on your LAN. The HTTP API isn't
  encrypted, so put it behind a TLS reverse proxy if it crosses untrusted networks.

## Bridge API

All requests need `Authorization: Bearer <token>`.

- `GET /v1/health` returns `{ok, ready, loading?, bridge_version, pi_version, mode, model, models_available, warning?, cwd, assistant_prompt, sessions, last_event_id, tuning, trace_seq}`.
- `POST /v1/turn` takes `{text, session_key, thread?, language, conversation_id, device_id, satellite_id, satellite?,
  instructions, budget_s, reset_after_s, cwd, detach_message, busy_message, empty_message?, continuation?,
  while_speaking?, same_speaker?, box_session?, turn?}`. The session is `session_key`, else `thread:<thread>`, else
  `conversation:<conversation_id>`; a request with none of the three is refused (400): where a turn comes from is
  always known. The log and the `agent.turn` trace event carry the client's address (`from`).
  Everything that answers in a session (turns, own turns, wake-ups, early answers) goes one after the other; a request
  while the session works in the background (or stays busy past the budget) is answered as a turn of its own
  afterwards (`done` with `queued` and a `task_id`; its answer comes as `task_done` with `followup: true`).
  `continuation: true` stops the answer started for the request before (if it is running or finished within
  `turn.continue_window_s` + 10 s) and answers both as one request. `while_speaking: true` (or an interruption noted
  for the session) has the decision model decide what was meant (`stop_meaning`). It streams NDJSON lines:
  - `{"t":"text","d":…}`: speech-ready text
  - `{"t":"activity","d":"bash: ls"}`
  - `{"t":"detached","task_id":…,"d":…}`
  - `{"t":"error","message":…}`
  - `{"t":"done", end?, control?, queued?, task_id?, continued?}`: `control` is what the voice device should do
    (`stop_speaking`, `resume_speaking`, `listen` or `end`); `end: true` comes with `control: "end"`; `continued` ends
    a request whose words went on in the next one.

  An empty answer is asked for again (`answer.empty_retries`), then `empty_message` (or a short default) is said. When
  an answer is cut off (the request went away, `/v1/abort`, an error), the next prompt in that session says so and
  about how much of it was heard.
- `POST /v1/abort` takes `{session_key}`.
- `POST /v1/decide` takes `{question, context?, text, readings?, silence_ms?}` and returns `{p}`, or
  `{readings: [{reading, p}]}` (most probable first) when readings are given or for `stop_meaning` (readings
  `stop_media`, `quiet_listen`, `end`, `nothing`). Questions: `turn_end`, `continuation`, `interruption`,
  `meant_for_me`, `end`, `stop_meaning`, `expects_answer`; `context` is the assistant's last answer. 404 without a
  decision model. The assistant has the same as a tool, `weigh_readings(text, readings[])`.
- `GET /v1/tuning` returns the tuning in effect `{version, hash, tuning}`; `POST /v1/tuning` takes the same and
  returns `{ok: true, hash}`.
- `GET /v1/trace?since=<seq>` returns `{seq, events}`: `agent.turn` (with `thread`, `conversation_id`, `satellite`,
  `session`, `notes`, `screen`, `end_p`, `decision_queries`, `timing`, `tools`, `detached`, `empty_retry`, `aborted`,
  `control`, `outcome`) and `agent.job` (`job`, `job_type`, `model`, `queued_ms`, `run_ms`, `status`, `reported`).
- `POST /v1/prompt` takes `{text | file, only_if_idle?, person?, title?, language?, data?}` and returns `{started, reason?,
  conversation_id?}` at once; the answer is a notice of kind `prompt` (see *Prompts run by automations*).
- `POST /v1/turn-check` takes `{text, silence_ms}` and returns `{complete: probability}`: has the speaker finished?
  For a turn detection service, asked while a satellite still listens. Uses the noise filter's classifier (Jev with a
  TypeSafe key); 404 without one.
- `POST /v1/interrupt-check` takes `{text, assistant_said}` and returns `{interrupt: probability}`: did someone mean
  to interrupt the assistant while it talked (full-duplex satellites)? Same classifier; 404 without one.
- `POST /v1/prepare` takes `{text, turn?}`: a turn detection service thinks the request is complete before Home
  Assistant has ended the turn. pi starts answering at once (turn 1: in a new conversation; later turns: in the
  conversation used last, within two minutes), but what it says and every tool call wait. When Home Assistant's request arrives with the same words
  (one word in ten may differ), that answer is adopted and streams straight away; other words, a request judged
  as noise, or nothing within 20 s, and it is thrown away: the session is rewound (a new one is deleted).
- `POST /v1/interruptions` takes `{who?, text, heard_part?, session_key?, thread?, conversation_id?, satellite_id?}`:
  a turn detection service says the assistant was interrupted. The next request in that conversation (within
  `interrupt.note_max_age_s`) gets a note in front: who interrupted, what they said, and where the answer was cut off.
  Without ids it goes to the conversation answering now (else the one used last). Returns `{ok, session_key?}`.
- `GET /v1/tasks/<task_id>` returns `{task_id, state: running|done|failed, seconds, tool?, text?, error?}` (404 if unknown;
  a request waiting for its busy conversation counts as running).
- `GET /v1/events?since=<id>` streams NDJSON events and pings every 15 s: `task_done` / `task_failed` (with
  `satellite_id`, `text`, `error`, `person`, `quiet_s`, `open_conversation_id`, `thread`, `expects_answer`,
  `followup`), `wakeup` (also with `thread` and `expects_answer`), and `notice` (`kind`
  `hamster`, `prompt` or `message`; the fields are those of `pi_agent_notice` above, plus `thread` and
  `expects_answer`: the decision model's verdict, cutoff `conversation.notice_expects_answer_p`), and `hamster` (`phase` `started`
  or `done`, the fields of the `pi_agent_hamster_*` events). With `&detail=1` also the hamsters' steps (`phase`
  `step`): live only, without an id, not replayed.

## Development

```sh
uv venv && uv pip install -r requirements_test.txt
.venv/bin/pytest                      # integration tests (fake bridge over real HTTP)
npm install && npm test               # bridge tests (speech filter, settings, prompt files)
pi -e .                               # try the extension from this checkout, then /va-bridge start
# end-to-end against a running bridge + pi:
PI_BRIDGE_URL=http://127.0.0.1:8787 PI_BRIDGE_TOKEN=... .venv/bin/pytest tests/test_live_bridge.py
```

Your own setup files are git-ignored, so `git pull` never conflicts with them: `docker/.env` (from
`.env.example`), `docker/SYSTEM.md` (from `SYSTEM.md.example`), `docker/compose.override.yaml` and
`docker/workspace/`.
