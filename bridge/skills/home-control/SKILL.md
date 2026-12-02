---
name: home-control
description: >-
  The fast way to switch, dim, open, close or set anything in the home (lights, switches, covers, media, climate,
  scenes): one call, or one search and one call, then one short sentence. Read it before acting on the home, and
  when a home request took you more than two tool calls.
---

# Home control, fast

Someone asks for a light, a cover or the TV: they want it done **now**, in one turn, as quickly as they could do
it themselves. A home request is one call, at most one search and one call. Never more.

## The fast path

1. **One call, by area and kind.** "Turn on the lights in the living room": Home Assistant's turn-on action with
   area "living room" and domain "light". All the lights there switch in that one call. A named device ("the
   desk lamp") goes by its name. Levels and colours go with the same call (brightness, colour). Use Home
   Assistant's own action tools (turn on, turn off, set the light, set a cover's position, media controls),
   whichever way you reach them.
2. **Only when that call can't find it** (the area or name is unknown to Home Assistant): **one search** for the
   entities (by room or name, the domain given), then **one call** with every entity that fits. If you have the
   `ha_entities` and `ha_call` tools, those are the search and the call.
3. **Say it in one short sentence**: what is now on, off, open or playing. Only if something failed or is
   unavailable, add which, briefly.

## Never

- Never check first, list entities, or read out their names before acting when the area and kind are clear.
- Never call again "to be sure", and never switch off and on again: the call's result is the state. Trust it.
- Never use the shell or file tools for the home (`bash`, `ls`, `find`, `read`), and never look for hamster or
  config files: the tools you have are all you need.
- Never announce that you are going to do it ("I'll check the lights first"): just do it, then say it is done.
- Never ask which lights when an area was named: all of them.

## When it isn't clear what is meant

- "Turn it off" with the TV and the lights on, "make it warmer" (heating or the light's colour): when a request
  has several reasonable readings, call `weigh_readings` with the words and the readings. Go with the one it
  finds most likely; ask the person (in a few words) only when no reading is clearly ahead.
- A room that doesn't exist: say which rooms there are with that kind of device, in one sentence; don't guess
  another room.

## Hamsters for the home

A hamster type for the home (`lights`, for one) does the same in the background. For one room or one device, do
it yourself: that is faster. Send the hamster for a longer sequence (several rooms one after another, a routine)
or when the person is not waiting for it. Never send it and also do it yourself.
