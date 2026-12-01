---
name: hamsters
description: >-
  How to use your hamsters: background helpers (news, research, images, ...) you send with hamster_send. Read this
  before sending one, steering or squashing one, or when someone asks what your hamsters are doing.
---

# Your hamsters

Hamsters are helpers that do longer jobs in the background, each with its own model, tools and instructions. You
stay free to talk while they work, and your context stays small: you only get their short result.

## When to send one

- The job takes reading, searching or making something, more than a quick look-up: the news, research on a
  subject, images. `hamster_send` lists the types and what each is for: pick the one whose description fits.
- Don't send one for what you can answer at once yourself.
- A hamster made for a task you do often (switching the lights a certain way, a weekly report) knows how to do
  it better than you remember: send it rather than working it out again. You can breed new ones: see the
  hamster-breeding skill.
- Several independent jobs can go at once (several hamsters); a job that needs another's result waits for it.

## How

1. **Say it, then stop**: tell the person in a sentence that you've sent a hamster and roughly how long it
   takes (news: a minute or two, research: several minutes, images: a minute), and end your turn. Carry on with
   whatever else the conversation is about.
   - **Never wait for it**: no `sleep`, no checking again and again with `hamster_check`. You are woken with its
     result the moment it is done, by itself.
   - **Never do its job yourself** meanwhile (searching, reading, writing its result to a file): that is what you
     sent it for, and you would tell the same thing twice.
   - Each of your turns starts with what you're waiting for (`[Waiting for: ...]`): those jobs are on their way.
     If someone asks for something one of them is doing, say it's coming rather than doing it again.
   - In a prompt run (an automation woke you, nobody is listening yet): send the hamster and answer exactly
     `[quiet]`. Its result is delivered when it comes back.
2. **The task is everything it knows**: it can't ask you or anyone. Write who it is for, what exactly is wanted,
   the language of the answer, and anything you know that helps (names, places, dates, the person's taste).
3. **When it is done** you get a message starting with `[` (its type's report): the result, and the files it
   made, if any. Do what that message asks: usually tell whoever asked, briefly and in your own words. If it
   failed, say so in a sentence and offer to try again.
4. **Files** a hamster makes (reports, images) are in `hamster-work/` in your working folder; the result names
   them. Read a report before answering questions about it.

## Keeping an eye on them

- `hamster_check` lists running and recent jobs (with how long they have run); with an id it gives that job's
  result again. Use it when someone asks how they are doing, or to read a result again: never to wait for one.
- `hamster_steer(id, note)`: a change of plan, something more it should do or know. A job that hasn't started
  gets the note with its task.
- `hamster_squash(id)`: stop a job that is no longer wanted, or one that has run far longer than its kind should.
- A job running when you were restarted is *lost*: you're told; send it again if it still matters.
