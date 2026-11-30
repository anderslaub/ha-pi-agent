"""Hamster runs, traced: events, log lines and logbook entries, from the bridge's `hamster` events.

Every job fires `pi_agent_hamster_started` and `pi_agent_hamster_done` (with the same `job_id`). With debug on (the
integration's Debug option, or Home Assistant's "Enable debug logging" for it), every step in between fires
`pi_agent_hamster_step` too: its task and system prompt, each model answer (text, thinking, tool calls, time,
tokens), each tool call (arguments, result, time), notes, a squash, a model that failed. All three are in the
logbook and in the log.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from homeassistant.core import HomeAssistant

from . import debug
from .const import EVENT_HAMSTER_DONE, EVENT_HAMSTER_STARTED, EVENT_HAMSTER_STEP

if TYPE_CHECKING:
    from . import PiAgentConfigEntry

LOGGER = logging.getLogger(f"{__package__}.hamsters")

PHASE_EVENTS = {"started": EVENT_HAMSTER_STARTED, "step": EVENT_HAMSTER_STEP, "done": EVENT_HAMSTER_DONE}


def verbose(entry: PiAgentConfigEntry) -> bool:
    """Whether the whole transcript is wanted: the Debug option, or debug logging for the integration."""
    return debug.enabled(entry) or logging.getLogger(__package__).isEnabledFor(logging.DEBUG)


def _s(ms: Any) -> str:
    return f"{ms / 1000:.1f}s" if isinstance(ms, (int, float)) else "?"


def _short(text: Any, n: int = 120) -> str:
    one = " ".join(str(text or "").split())
    return one if len(one) <= n else f"{one[:n]}…"


def _tokens(data: dict[str, Any]) -> str:
    i, o = data.get("tokens_in") or 0, data.get("tokens_out") or 0
    return f", {i}→{o} tokens" if i or o else ""


def _cost(data: dict[str, Any]) -> str:
    c = data.get("cost")
    return f", ${c:.4f}" if isinstance(c, (int, float)) and c > 0 else ""


def describe(data: dict[str, Any]) -> str:
    """One line for a hamster event (the logbook message and the log line), without the hamster's name."""
    phase = data.get("phase")
    job = f"job {data.get('job_id')}"
    if phase == "started":
        return f"started ({job}, model {data.get('model')}, waited {_s(data.get('waited_ms'))}): {_short(data.get('task'))}"
    if phase == "done":
        status = data.get("status")
        what = _short(data.get("result")) if status == "done" else _short(data.get("error"), 200)
        files = data.get("files") or []
        return (
            f"{status} after {_s(data.get('total_ms'))} ({job}, ran {_s(data.get('run_ms'))}, "
            f"{data.get('turns') or 0} turn(s), {data.get('steps') or 0} step(s){_tokens(data)}{_cost(data)}"
            f"{', model ' + str(data['model']) if data.get('model') else ''}"
            f"{f', {len(files)} file(s)' if files else ''}): {what}"
        )
    at = f"#{data.get('n')} +{_s(data.get('t_ms'))} ({job})"
    kind = data.get("kind")
    if kind == "task":
        return f"{at} task for {data.get('model')}: {_short(data.get('text'))}"
    if kind == "assistant":
        calls = ", ".join(str(c.get("name")) for c in data.get("tool_calls") or [])
        stop = data.get("stop")
        flag = f" [{stop}: {_short(data.get('error'), 200)}]" if stop in ("error", "aborted", "length") else ""
        said = f": {_short(data.get('text'))}" if data.get("text") else ""
        return f"{at} model {data.get('model') or ''} {_s(data.get('ms'))}{_tokens(data)}{_cost(data)}{flag}{f', calls {calls}' if calls else ''}{said}"
    if kind == "tool":
        failed = " FAILED" if data.get("failed") else ""
        return f"{at} tool {data.get('name')} {_s(data.get('ms'))}{failed}: {_short(data.get('args'), 160)} -> {_short(data.get('result'), 80)}"
    if kind == "note":
        return f"{at} note: {_short(data.get('text'))}"
    if kind == "squash":
        return f"{at} squashed"
    if kind == "model_failed":
        return f"{at} model {data.get('model')} failed: {_short(data.get('error'), 200)}"
    if kind == "images":
        return f"{at} images by {data.get('model')} in {_s(data.get('ms'))}: {', '.join(data.get('files') or [])}"
    return f"{at} {kind}"


def handle(hass: HomeAssistant, entry: PiAgentConfigEntry, event: dict[str, Any]) -> None:
    """A `hamster` event from the bridge: the Home Assistant event, and the log line."""
    name = PHASE_EVENTS.get(str(event.get("phase")))
    if name is None:
        return
    full = verbose(entry)
    if name == EVENT_HAMSTER_STEP and not full:
        return
    data = {k: v for k, v in event.items() if k not in ("t", "id")}
    hass.bus.async_fire(name, data)
    # the log: started and done at INFO (shown when debug is on), the steps too in debug
    if full and LOGGER.getEffectiveLevel() > logging.INFO:
        LOGGER.setLevel(logging.INFO)
    LOGGER.info("Hamster %s %s", data.get("type"), describe(data))
