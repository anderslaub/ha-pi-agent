"""Conversation tuning: the values that shape a conversation, from one shared file.

Another integration (Kattio) loads `conversation-tuning.yaml` and shares it in `hass.data["conversation_tuning"]` as
`{"version": 1, "hash": "<8 hex>", "tuning": {<nested sections>}}`, and fires `conversation_tuning_updated` when it
changes. This integration only reads the keys it owns; without the shared copy (or a key in it) the built-in default
is used. The values are read when needed, so a change applies at once.
"""

from __future__ import annotations

from typing import Any

from homeassistant.core import HomeAssistant

DATA_TUNING = "conversation_tuning"
EVENT_TUNING_UPDATED = "conversation_tuning_updated"

# The keys this integration applies, with their defaults (contracts/tuning.md)
NOISE_RETRY_S = "conversation.noise_retry_s"
REWAKE_CONTINUE_S = "conversation.rewake_continue_s"
NOTICE_REPLY_S = "conversation.notice_reply_s"
CONTINUE_WINDOW_S = "turn.continue_window_s"
MAX_TURN_S = "turn.end.max_turn_s"
BUDGET_S = "answer.budget_s"
TASK_CHECK_S = "answer.task_check_s"
TRACE_TEXT = "trace.text"

DEFAULTS: dict[str, Any] = {
    NOISE_RETRY_S: 120,
    REWAKE_CONTINUE_S: 120,
    NOTICE_REPLY_S: 300,
    CONTINUE_WINDOW_S: 2.0,
    MAX_TURN_S: 30,
    BUDGET_S: 15,
    TASK_CHECK_S: 180,
    TRACE_TEXT: True,
}

_MISSING = object()


def _sections(hass: HomeAssistant) -> dict[str, Any]:
    shared = hass.data.get(DATA_TUNING)
    if not isinstance(shared, dict):
        return {}
    inner = shared.get("tuning")
    return inner if isinstance(inner, dict) else shared


def lookup(hass: HomeAssistant, key: str) -> Any:
    """The value the shared file sets for a dotted key (`turn.end.silence_s`), else None."""
    node: Any = _sections(hass)
    if isinstance(node, dict) and key in node:  # a flat copy ("conversation.notice_reply_s": 300) works too
        return node[key]
    for part in key.split("."):
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return node


def get(hass: HomeAssistant, key: str, default: Any = _MISSING) -> Any:
    """A tuning value: the shared file's, else the given default, else the contract's default. A number key with a
    value that is no number falls back to the default."""
    fallback = DEFAULTS.get(key) if default is _MISSING else default
    value = lookup(hass, key)
    if value is None:
        return fallback
    if isinstance(fallback, bool):
        return bool(value)
    if isinstance(fallback, (int, float)):
        try:
            return float(value)
        except (TypeError, ValueError):
            return fallback
    return value


def seconds(hass: HomeAssistant, key: str, default: Any = _MISSING) -> float:
    """A duration in seconds."""
    return float(get(hass, key, default))


def tuning_hash(hass: HomeAssistant) -> str | None:
    """The hash of the tuning in effect, for traces (None: built-in defaults only)."""
    shared = hass.data.get(DATA_TUNING)
    if isinstance(shared, dict) and shared.get("hash"):
        return str(shared["hash"])
    return None
