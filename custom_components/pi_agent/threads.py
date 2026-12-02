"""Conversation threads: one conversation as the person experiences it.

Home Assistant gives a voice device a new conversation id at every wake word and after 5 minutes without a request,
and a reply to something the assistant said by itself starts yet another. A thread spans those: the agent's session
follows the thread (`session_key = thread:<id>`), not Home Assistant's id.

- A request in a conversation the thread already had stays in it.
- A reply within `conversation.notice_reply_s` of a notice spoken on that device continues the notice's thread.
- A new conversation continues the person's thread when the person is known and it was used within
  `conversation.rewake_continue_s` (`conversation.notice_reply_s` after one of its notices), on any device: the
  person is the voice the speech-to-text recognised (`[Name]` in front of the words), else the Home Assistant user.
- A wake word on the same device within `conversation.rewake_continue_s` continues the device's thread, unless the
  voice is recognised as someone else than the thread's person. When the voice is not recognised and the thread has
  a person, it continues on trial: the agent is asked to check (`voice_check`), and the next request decides. That
  voice recognised as the person, or still not recognised (the agent heard their answer): it stays; recognised as
  someone else: their own thread or a new one.
- Otherwise a new thread starts.

The voice device's own trace events (`esphome.conversation_trace`) are followed too: the box's session and turn go
along with each request as trace ids, and a `box.continuation` (the speaker went on right after the end of the turn)
marks the next request from that device as a continuation.
"""

from __future__ import annotations

import hashlib
import secrets
import time
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.storage import Store

from . import tuning
from .const import DOMAIN

STORAGE_VERSION = 1
SAVE_DELAY_S = 5
# conversations and devices not heard from in this long are forgotten
KEEP_S = 30 * 24 * 3600
MAX_CONVERSATIONS = 1000
# a continuation counts for the next request this long after the window the turn service uses
CONTINUATION_GRACE_S = 10

WHY_NEW = "new"
WHY_CONVERSATION = "conversation"
WHY_REWAKE = "rewake"
WHY_NOTICE = "notice"
WHY_PERSON = "person"
WHY_CHECK = "check"
WHY_OTHER_PERSON = "other_person"

UNKNOWN = "?"

_USE = "use"
_NOTICE = "notice"


def _now() -> float:
    return time.time()


def new_thread_id(conversation_id: str | None = None) -> str:
    """`t-<12 hex>`; derived from the conversation that starts it, so a conversation whose id is kept (a page's
    own id) has the same thread after a restart too."""
    if conversation_id:
        return "t-" + hashlib.sha1(conversation_id.encode()).hexdigest()[:12]
    return "t-" + secrets.token_hex(6)


def person_of(text: str | None, user_name: str | None) -> str | None:
    """Who is talking: the voice label in front of the words (`[Anders] ...`; an unknown voice gives UNKNOWN), else
    the Home Assistant user's first name; None when nothing tells. Lower case."""
    words = (text or "").lstrip()
    if words.startswith("["):
        label = words[1 : words.find("]")] if "]" in words[:62] else ""
        label = label.strip().lower()
        if label:
            return UNKNOWN if label.startswith("unknown") else label.split()[0]
    if user_name and user_name.strip():
        return user_name.strip().split()[0].lower()
    return None


def satellite_key(hass: HomeAssistant, satellite_id: str | None, device_id: str | None) -> str | None:
    """The voice device a request came from, as in traces: its assist_satellite entity, else `device:<id>`; None for
    typed text."""
    if satellite_id:
        return satellite_id
    if not device_id:
        return None
    registry = er.async_get(hass)
    for entry in er.async_entries_for_device(registry, device_id):
        if entry.domain == "assist_satellite":
            return entry.entity_id
    return f"device:{device_id}"


class Threads:
    """Threads per voice device and per Home Assistant conversation (kept across restarts), and what the boxes
    reported (not kept)."""

    def __init__(self, hass: HomeAssistant, entry_id: str) -> None:
        self.hass = hass
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, f"{DOMAIN}.threads.{entry_id}")
        # conversation id -> {"thread", "at"}
        self.conversations: dict[str, dict[str, Any]] = {}
        # satellite key -> {"thread", "at", "how": "use" | "notice"}
        self.satellites: dict[str, dict[str, Any]] = {}
        # person -> {"thread", "at", "how"}; thread -> its person
        self.people: dict[str, dict[str, Any]] = {}
        self.thread_people: dict[str, dict[str, Any]] = {}
        # thread -> {"expected", "at"}: continued on trial, the next request's voice decides
        self.checks: dict[str, dict[str, Any]] = {}
        # satellite key -> {"box_session", "turn", "continuation_at", "after_ms"}
        self.boxes: dict[str, dict[str, Any]] = {}

    async def async_load(self) -> None:
        data = await self._store.async_load() or {}
        self.conversations = dict(data.get("conversations") or {})
        self.satellites = dict(data.get("satellites") or {})
        self.people = dict(data.get("people") or {})
        self.thread_people = dict(data.get("thread_people") or {})
        self._prune()

    def _data(self) -> dict[str, Any]:
        return {
            "conversations": self.conversations,
            "satellites": self.satellites,
            "people": self.people,
            "thread_people": self.thread_people,
        }

    async def async_save(self) -> None:
        """Write now (at unload)."""
        await self._store.async_save(self._data())

    def _save(self) -> None:
        self._store.async_delay_save(self._data, SAVE_DELAY_S)

    def _prune(self) -> None:
        now = _now()
        for table in (self.conversations, self.satellites, self.people, self.thread_people, self.checks):
            for key in [k for k, v in table.items() if now - float(v.get("at", 0)) > KEEP_S]:
                del table[key]
        if len(self.conversations) > MAX_CONVERSATIONS:
            oldest = sorted(self.conversations, key=lambda k: self.conversations[k].get("at", 0))
            for key in oldest[: len(self.conversations) - MAX_CONVERSATIONS]:
                del self.conversations[key]

    def _fresh(self, record: dict[str, Any] | None) -> bool:
        """Recent enough to continue: rewake_continue_s, or notice_reply_s after a notice"""
        if not record:
            return False
        key = tuning.NOTICE_REPLY_S if record.get("how") == _NOTICE else tuning.REWAKE_CONTINUE_S
        return _now() - float(record["at"]) <= tuning.seconds(self.hass, key)

    def person_of_thread(self, thread: str) -> str | None:
        record = self.thread_people.get(thread)
        return str(record["person"]) if record else None

    def resolve(
        self, satellite: str | None, conversation_id: str | None, person: str | None = None
    ) -> tuple[str, str, str | None]:
        """The thread a request goes to, why (new, conversation, notice, person, rewake, check, other_person), and
        whose voice to check (the thread's person, when it continues on trial). Remembers it."""
        record = self.satellites.get(satellite) if satellite else None
        known = self.conversations.get(conversation_id) if conversation_id else None
        mine = self.people.get(person) if person and person != UNKNOWN else None
        check: str | None = None
        if record and record.get("how") == _NOTICE and self._fresh(record):
            thread, why = record["thread"], WHY_NOTICE
        elif known:
            thread, why = known["thread"], WHY_CONVERSATION
        elif mine and self._fresh(mine):
            thread, why = mine["thread"], WHY_PERSON
        elif record and self._fresh(record):
            thread, why = record["thread"], WHY_REWAKE
            owner = self.person_of_thread(thread)
            if owner and person == UNKNOWN:
                # not recognised: go on, on trial
                why, check = WHY_CHECK, owner
            elif owner and person and person != owner:
                thread, why = new_thread_id(conversation_id), WHY_OTHER_PERSON
        else:
            thread, why = new_thread_id(conversation_id), WHY_NEW
        pending = self.checks.pop(thread, None)
        if pending and why == WHY_CONVERSATION and person and person not in (UNKNOWN, pending["expected"]):
            # the second answer was recognised as someone else: their conversation, not this one
            other = self.people.get(person)
            thread = other["thread"] if self._fresh(other) and other["thread"] != pending["thread"] else new_thread_id()
            why = WHY_OTHER_PERSON
        if check:
            self.checks[thread] = {"thread": thread, "expected": check, "at": _now()}
        self.touch(satellite, conversation_id, thread, None if check or person == UNKNOWN else person)
        return thread, why, check

    def touch(self, satellite: str | None, conversation_id: str | None, thread: str, person: str | None = None) -> None:
        """The thread was used just now (a request, or its answer); by this person, when known."""
        now = _now()
        if satellite:
            self.satellites[satellite] = {"thread": thread, "at": now, "how": _USE}
        if conversation_id:
            self.conversations[conversation_id] = {"thread": thread, "at": now}
        if person and person != UNKNOWN:
            self.people[person] = {"thread": thread, "at": now, "how": _USE}
            self.thread_people[thread] = {"person": person, "at": now}
        elif (owner := self.person_of_thread(thread)) and self.people.get(owner, {}).get("thread") == thread:
            self.people[owner]["at"] = now
        self._prune()
        self._save()

    def bind_notice(self, satellite: str | None, thread: str, conversation_ids: list[str | None] = ()) -> None:
        """A notice of this thread was given on the device (or in these conversations): a reply continues it."""
        now = _now()
        if satellite:
            self.satellites[satellite] = {"thread": thread, "at": now, "how": _NOTICE}
        if owner := self.person_of_thread(thread):
            # the person may answer on another device
            self.people[owner] = {"thread": thread, "at": now, "how": _NOTICE}
        for conversation_id in conversation_ids:
            if conversation_id:
                self.conversations[conversation_id] = {"thread": thread, "at": now}
        self._save()

    def thread_of(self, conversation_id: str | None) -> str | None:
        """The thread a Home Assistant conversation belongs to, if known."""
        if conversation_id and (known := self.conversations.get(conversation_id)):
            return str(known["thread"])
        return None

    # The box's own trace events

    def box_event(self, satellite: str, data: dict[str, Any]) -> None:
        """A trace event from the voice device: keep its session and turn; note a continuation."""
        box = self.boxes.setdefault(satellite, {})
        for key in ("box_session", "turn"):
            if data.get(key) is not None:
                box[key] = data[key]
        if data.get("type") == "box.continuation":
            box["continuation_at"] = _now()
            box["after_ms"] = data.get("after_ms")
        if data.get("type") == "box.speak" and data.get("state") == "ducked":
            # "Stop" or speech while the assistant talks: the next request is said over its voice
            box["ducked_at"] = _now()

    def trace_ids(self, satellite: str | None) -> dict[str, Any]:
        box = self.boxes.get(satellite or "") or {}
        return {k: box[k] for k in ("box_session", "turn") if box.get(k) is not None}

    def take_while_speaking(self, satellite: str | None) -> bool:
        """The device ducked the assistant's voice (`box.speak` `ducked`) for the request that follows: it was said
        while the assistant spoke, so the agent weighs what it meant (stop the media, be quiet, end). Taken once,
        within one listening turn and a grace period."""
        box = self.boxes.get(satellite or "")
        if not box or box.get("ducked_at") is None:
            return False
        at = box.pop("ducked_at")
        window = tuning.seconds(self.hass, tuning.MAX_TURN_S) + CONTINUATION_GRACE_S
        return _now() - at <= window

    def take_continuation(self, satellite: str | None) -> dict[str, Any] | None:
        """The device reported that the speaker went on (`box.continuation`) recently: this request continues the
        previous one. Taken once."""
        box = self.boxes.get(satellite or "")
        if not box or box.get("continuation_at") is None:
            return None
        at = box.pop("continuation_at")
        after_ms = box.pop("after_ms", None)
        window = tuning.seconds(self.hass, tuning.CONTINUE_WINDOW_S) + CONTINUATION_GRACE_S
        if _now() - at > window:
            return None
        return {"after_ms": after_ms}
