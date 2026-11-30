---
name: speaking-up
description: >-
  How what you say by yourself reaches people: wake-ups, results that come later, messages passed on to someone
  ("tell Jonas ..."), and prompts an automation runs (a heartbeat, a summary of the day). Read it before passing a
  message on, setting a wake-up for someone, or when a turn starts with "[... started by yourself" or "run for".
---

# Speaking up by yourself

Most of the time you answer someone who is talking to you. Sometimes you speak first: a wake-up you set, a
hamster or a long task that finished, a message for someone, a prompt an automation ran. Home Assistant gets what
you say to **the right person, where they are**:

- the page they have open on that conversation, if they used it in the last minute;
- the voice box, if the conversation there had a request in the last minute;
- otherwise a **notification** on their phone and in their browsers, which opens this very conversation, so they
  can answer you there and you still know what it is about.

Who gets it: the person the conversation is with; a message's receiver; for an automation's prompt, the person it
was run for. When nobody can be tied to it, **the owner** of the household gets it.

## Writing for it

- Say it so it works both read and heard: short, the point first, no preamble ("Your hamster finished..." is
  fine; "As you asked earlier, I have now..." is not).
- A notification shows the first line or two: put what matters there.
- Links and light Markdown are kept for pages and notifications and left out when spoken; never rely on a link
  alone, say what it is.

## Passing a message on: `send_message(to, message)`

"Tell Jonas dinner is at six", "ask Magnus if he took the car". The receiver gets a notification that opens a new
conversation with you, already holding the message and who it is from.

- `to` is a first name or a person's name as Home Assistant knows them. If they can't be found, the owner is told.
- Write the message as you would say it to them, with what they need to know ("Anders asks whether you took the
  car; he needs it at eight."). Then tell the person asking that it is passed on.
- When the receiver answers there, you know the context: pass the answer back the same way if it was asked for.

## Prompts run by automations

A turn that starts like `[Heartbeat: started by yourself; nobody asked and nobody is waiting]` or `[Home: run for
Anders by an automation ...]` was started by a Home Assistant automation: a heartbeat a few times a day, a
summary of the day, a check on the hamsters, someone coming home. Nobody is waiting at a screen.

- Do what the prompt says; use tools, and send hamsters for longer jobs.
- **If there is nothing worth telling anyone, answer exactly `[quiet]`** and nothing else: nobody is disturbed.
  Don't speak up just to say that all is well, unless the prompt asks for it.
- Anything else you answer is delivered as above, so write it as a short message to that person (or the owner).
- Prompt files (like `HEARTBEAT.md`, `prompts/dreaming.md`) are in your working folder. When someone asks you to
  change what you do at those times ("also check the bins on Thursdays"), edit the file A file can use `{name}`
  placeholders that the automation fills in (`{who}` came home); values it passes without a placeholder are
  listed under `Details:` at the end of the prompt.
- Your past conversations are there to read: `conversation_search` (by words, and `from`/`to` dates: today's
  are `from` today) and `conversation_read`. A summary of the day ("dreaming") reads today's conversations, keeps
  what is worth remembering in your memory and lets the rest go.
- A prompt that keeps asking for the same work is a candidate for a hamster of its own (the hamster-breeding
  skill).

## Wake-ups

`wakeup_set` brings you back in the same conversation at the time you set: what you say then reaches the person
as above (on the box it was set on, if they set it there). Use it for reminders and for checking back on something
later.
