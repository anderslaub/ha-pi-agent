"""Trace events: what this integration decided in a conversation, for the conversation trace (contracts/trace.md).

Each is a `conversation_trace` bus event with the trace event as its data. A trace collector (the Kattio integration)
merges them with the box's, the turn service's and the bridge's events into one record per turn.
"""

from __future__ import annotations

from itertools import count
import time
from typing import Any

from homeassistant.core import HomeAssistant

from . import tuning

EVENT_TRACE = "conversation_trace"
# The box reports its own trace events as ESPHome events
EVENT_BOX_TRACE = "esphome.conversation_trace"

# Events of this integration (the voice layer)
THREAD = "voice.thread"  # which thread a request went to, and why (new, conversation, notice, rewake)
CONTINUATION = "voice.continuation"  # the request continues the previous one (the speaker went on)
CONTROL = "voice.control"  # a control command sent to the voice device
AFTER_ANSWER = "voice.after_answer"  # whether the device listens again after the answer, and why
NOTICE = "notice"  # a notice this integration delivered itself (announce on)

_seq = count(1)


def fire(hass: HomeAssistant, event_type: str, /, **fields: Any) -> dict[str, Any]:
    """Fire one trace event; fields that are None are left out. Returns the event's data."""
    data: dict[str, Any] = {
        "t": int(time.time() * 1000),
        "type": event_type,
        "seq": next(_seq),
        "source": "pi_agent",
    }
    if (hash_ := tuning.tuning_hash(hass)) is not None:
        data["tuning"] = hash_
    data.update({k: v for k, v in fields.items() if v is not None})
    hass.bus.async_fire(EVENT_TRACE, data)
    return data
