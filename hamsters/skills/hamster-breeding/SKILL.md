---
name: hamster-breeding
description: >-
  How to breed a new hamster type (a background helper with one job) or improve one: when someone asks for a new
  hamster, and when you have just worked out a task the hard way that will come again (switching lights, a
  report, a routine). A hamster is how you remember how a task is done. Read this before writing a hamster file.
---

# Breeding hamsters

A hamster type is a Markdown file: its model, its tools and its instructions. Each one does **one thing** well,
every time, with what you learned put into its instructions. You don't remember between conversations how a
task was done; a hamster does. Breed one so the next time is a single `hamster_send`.

## When

- Someone asks for a new hamster, or for a hamster to do something differently.
- You just did something the hard way: many tool calls to find out how (which lights are in the living room
  and which action dims them; where a report gets its numbers). It will come again: offer to breed a hamster
  that knows how ("Shall I breed a hamster for the living room lights, so it's quicker next time?").
- An automation's prompt keeps asking for the same kind of work.

Don't breed one for something you'd do in one or two tool calls, or for a one-off. On your own initiative, ask
first; say what it will do and which model it uses (some cost money per use).

## How

1. **`hamster_supplies`**: the folder for type files, the hamsters there are, the chat and image models you can
   use (with working credentials), the tools and MCP servers.
2. **Write the file** with `write`: `<folder>/<name>.md` (the folder from step 1). Change an existing one with
   `edit`. Hamsters someone else wrote: change them only when asked.
3. **`hamster_supplies` again**: is it listed, or is its file listed with an error? Fix and check again.
4. **Try it** with a small, real task (`hamster_send` with its name: new types can be sent at once). Read the
   result. Not right: improve the instructions, try again.
5. **Keep it up to date.** When a job fails or it did something the slow way, or someone corrects it, put what
   was learned into its instructions (an entity was renamed, a better source, a step it keeps missing).

## The file

```markdown
---
name: lights            # short, lowercase (a-z 0-9 - _); the file name when left out
description: >-         # what it does and when to send it: you choose hamsters by this
  Switches and dims the lights, by room or scene. Send it for "turn on/off/dim the lights in ...".
index: switch or dim lights by room (seconds)    # its line in the type index in your prompt (short)
models: [provider/model, provider/other-model]   # tried in this order (from hamster_supplies)
thinking: off           # off, minimal, low, medium, high (for models that think)
tools: [ha_entities, ha_call]                    # only what it needs
image_models: []        # for make_image (image models from hamster_supplies)
max_turns: 4            # default 20
timeout_minutes: 1      # default 10
concurrency: 2          # jobs of this type at once, default 2
result: |               # the form of its final answer: this is what comes back into the chat
  One line: what it did, or what it couldn't do and why.
report: |               # the message you get when it is done (optional; default: header + result)
  [Lights (job {id})] {result}
---
The instructions (its system prompt): everything it knows. ...
```

`report` placeholders: only `{name}` `{id}` `{status}` `{task}` `{result}` `{error}` `{files}`; a line whose
placeholders are all empty is left out. Anything else (`{room}`, `{lamp}`) is never filled: it is taken out and
`hamster_supplies` lists the file with a warning. Details of one job (the room) belong in its **result**: make
the `result` form ask for them. Keep `report` to the result and, if needed, one line on what to do with it; the
task is known already. Without `report` you get `[Hamster <name>, job <id>: done]`, the result and its files.

### Tools

- `ollama_web_search`, `ollama_web_fetch`: the web.
- `make_image`: images with its `image_models`, saved in its folder.
- `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`: files and commands. Its working folder is its own
  (`hamster-work/<date>-<name>-<id>/` in your folder); files it makes there are listed in its result. Give
  `bash` and `write` only to hamsters that need them.
- `ha_entities`, `ha_call`: Home Assistant, the fast way: one search (by room, name or id, with states and
  areas) and one service call on all the entities found, which returns their states after it. For hamsters
  that switch or set things in the home (lights, covers, scenes). No shell, no files.
- `home_index`, `home_control`, `home_read`: Home Assistant through its MCP server, with the areas and their
  lights, switches and sensors from a list kept for a day. Don't breed a type for the house: the `home` type does
  lights, switches and readings; send it.
- `mcp`: the MCP servers (Home Assistant among them), through `codemode` scripts (`tools.mcp__<server>__<tool>`)
  and `tool_search`. Slower: for hamsters that need more of the home than a search and a call.

### The instructions

The hamster has nothing else: not your memory, not your skills, not the conversation. Write them for a capable
stranger:

- Its job in one sentence, and what it must not do (only the lights, never locks or alarms).
- The facts you worked out, concretely: entity ids, areas, action names and their fields, file paths, sources,
  quirks ("the hallway light is a switch, not a light: it can't dim"; "the kitchen spots are a group").
- The steps, in order, and how it knows it worked: `ha_call` returns the states after the call, so no second
  call "to be sure", and no switching off and on again.
- What to do when something doesn't fit (an unknown room: do nothing and say so).

Keep it short and specific (most are 10 to 40 lines); facts beat general advice. The task you send carries the
details of one job; the type carries what is always true.

### A hamster that is an image model

When its `models` name an image model, it is the image model: no tools, no turns. The task is the subject and the
instructions are the style; `{task}` in the instructions puts the task there, otherwise the task comes first. Its
images are saved in its folder.

```markdown
---
name: sketch
description: Quick pencil sketches of anything. Send it for "sketch ...".
models: [openrouter/black-forest-labs/flux.2-klein-4b]
---
A loose pencil sketch of {task}, on white paper, soft shading, no text.
```

### Models

Choose from `hamster_supplies`. A small, fast model for simple, well-described work (lights, a fixed report),
with thinking off, few tools and a low `max_turns`: such a hamster is done in seconds. A larger one for reading,
judging and writing (research). List a second one in case the first is unavailable.
Never write keys or passwords in a hamster file.
