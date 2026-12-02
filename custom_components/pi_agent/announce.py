"""Whether this integration speaks (announces) what the assistant says by itself.

One delivery path: when an integration that delivers the pi_agent_notice events is loaded (Kattio), it does, and
this integration only fires the events. Otherwise this integration announces them on the voice device, or makes a
persistent notification. The option can force either way.
"""

from __future__ import annotations

from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import ANNOUNCE_AUTO, ANNOUNCE_OFF, ANNOUNCE_ON, CONF_ANNOUNCE, NOTICE_DELIVERY_DOMAINS


def announce_mode(value: Any) -> str:
    """The option's mode; older entries have a bool (true: auto, false: off)."""
    if value is False or value == ANNOUNCE_OFF:
        return ANNOUNCE_OFF
    if value == ANNOUNCE_ON:
        return ANNOUNCE_ON
    return ANNOUNCE_AUTO


def notice_delivery_loaded(hass: HomeAssistant) -> str | None:
    """The domain of a loaded integration that delivers notices itself, if any."""
    for domain in NOTICE_DELIVERY_DOMAINS:
        if hass.config_entries.async_loaded_entries(domain):
            return domain
    return None


def announce_enabled(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Speak notices here? On: always; off: never; auto: unless another integration delivers them."""
    mode = announce_mode(entry.options.get(CONF_ANNOUNCE, ANNOUNCE_AUTO))
    if mode == ANNOUNCE_AUTO:
        return notice_delivery_loaded(hass) is None
    return mode == ANNOUNCE_ON
