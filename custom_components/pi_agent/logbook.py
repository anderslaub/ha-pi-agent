"""Logbook entries for the hamsters' trace (hamsters.py): started, each step (with debug on) and done."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from homeassistant.components.logbook import LOGBOOK_ENTRY_MESSAGE, LOGBOOK_ENTRY_NAME
from homeassistant.core import Event, HomeAssistant, callback

from .const import DOMAIN, EVENT_HAMSTER_DONE, EVENT_HAMSTER_STARTED, EVENT_HAMSTER_STEP
from .hamsters import describe


@callback
def async_describe_events(
    hass: HomeAssistant,
    async_describe_event: Callable[[str, str, Callable[[Event], dict[str, Any]]], None],
) -> None:
    """Describe the hamster events."""

    @callback
    def describe_hamster(event: Event) -> dict[str, Any]:
        return {
            LOGBOOK_ENTRY_NAME: f"Hamster {event.data.get('type')}",
            LOGBOOK_ENTRY_MESSAGE: describe(dict(event.data)),
        }

    for name in (EVENT_HAMSTER_STARTED, EVENT_HAMSTER_STEP, EVENT_HAMSTER_DONE):
        async_describe_event(DOMAIN, name, describe_hamster)
