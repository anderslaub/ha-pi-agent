"""Pi Agent: use the pi coding agent harness as a Home Assistant conversation agent."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import logging
from typing import Any

from homeassistant.components import persistent_notification
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_API_TOKEN, CONF_URL, Platform
from homeassistant.core import Event, HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse, callback
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType
import voluptuous as vol

from .client import BridgeAuthError, BridgeError, PiBridgeClient
from . import debug, hamsters, trace, tuning
from .announce import announce_enabled
from .const import (
    CONF_FAILED_MESSAGE,
    DEFAULT_OPTIONS,
    DOMAIN,
    EVENT_NOTICE,
    EVENT_TASK_FINISHED,
    EVENT_WAKEUP,
    SATELLITE_START_CONVERSATION,
    READY_CHECK_SECONDS,
    TASK_CHECK_SECONDS,
)
from .satellite import async_set_loading, async_set_working, pi_pipeline, tts_media_id
from .threads import Threads, satellite_key

_LOGGER = logging.getLogger(__name__)

PLATFORMS = [Platform.CONVERSATION]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

SERVICE_RUN_PROMPT = "run_prompt"
RUN_PROMPT_SCHEMA = vol.Schema(
    {
        vol.Optional("config_entry_id"): cv.string,
        vol.Optional("text"): cv.string,
        vol.Optional("file"): cv.string,
        vol.Optional("only_if_idle", default=False): cv.boolean,
        vol.Optional("person"): cv.string,
        vol.Optional("title"): cv.string,
        vol.Optional("language"): cv.string,
        vol.Optional("data"): vol.Any(None, dict),
    }
)


@dataclass
class PiAgentData:
    """Runtime data."""

    client: PiBridgeClient
    agent_entity_id: str | None = None
    # background tasks in progress: task_id -> who asked (satellite_id, device_id, conversation_id, ...)
    tasks: dict[str, dict[str, Any]] = field(default_factory=dict)
    # task ids whose result was delivered (by the event stream or the status check), so it is never announced twice
    delivered: list[str] = field(default_factory=list)
    # noise filter: conversation_id -> {"at": monotonic time, "heard": text, "said": remark} after a remark about
    # background noise, so the answer to it is screened too
    noise: dict[str, dict[str, Any]] = field(default_factory=dict)
    # conversation threads per voice device and conversation (threads.py)
    threads: Threads | None = None  # type: ignore[assignment]


type PiAgentConfigEntry = ConfigEntry[PiAgentData]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """The actions: run_prompt"""

    async def run_prompt(call: ServiceCall) -> ServiceResponse:
        entry = _entry_for(hass, call.data.get("config_entry_id"))
        text = (call.data.get("text") or "").strip()
        file = (call.data.get("file") or "").strip()
        if bool(text) == bool(file):
            raise ServiceValidationError("Give a prompt text or a prompt file (one of them)")
        request: dict[str, Any] = {"only_if_idle": call.data["only_if_idle"]}
        if text:
            request["text"] = text
        if file:
            request["file"] = file
        for key in ("person", "title"):
            if value := (call.data.get(key) or "").strip():
                request[key] = value
        request["language"] = call.data.get("language") or hass.config.language
        if data := call.data.get("data"):
            request["data"] = {str(k): v for k, v in data.items()}
        try:
            result = await entry.runtime_data.client.run_prompt(request)
        except BridgeError as err:
            raise ServiceValidationError(str(err)) from err
        debug.log(hass, entry, f"Run prompt ({request.get('title') or file or 'text'}): {result}")
        return {
            "started": bool(result.get("started")),
            "reason": result.get("reason"),
            "conversation_id": result.get("conversation_id"),
        }

    hass.services.async_register(
        DOMAIN, SERVICE_RUN_PROMPT, run_prompt, schema=RUN_PROMPT_SCHEMA, supports_response=SupportsResponse.OPTIONAL
    )
    return True


def _entry_for(hass: HomeAssistant, entry_id: str | None) -> PiAgentConfigEntry:
    """The loaded Pi Agent entry asked for, or the only (first) loaded one"""
    entries = [e for e in hass.config_entries.async_loaded_entries(DOMAIN)]
    if entry_id:
        entries = [e for e in entries if e.entry_id == entry_id]
    if not entries:
        raise ServiceValidationError("No Pi Agent is set up and running" + (f" with id {entry_id}" if entry_id else ""))
    return entries[0]


async def async_setup_entry(hass: HomeAssistant, entry: PiAgentConfigEntry) -> bool:
    """Set up Pi Agent from a config entry."""
    client = PiBridgeClient(
        async_get_clientsession(hass), entry.data[CONF_URL], entry.data[CONF_API_TOKEN]
    )
    try:
        info = await client.health()
    except BridgeAuthError as err:
        raise ConfigEntryAuthFailed(str(err)) from err
    except BridgeError as err:
        raise ConfigEntryNotReady(str(err)) from err

    threads = Threads(hass, entry.entry_id)
    await threads.async_load()
    entry.runtime_data = PiAgentData(client=client, threads=threads)
    _async_follow_traces(hass, entry)
    entry.async_create_background_task(
        hass,
        _async_listen_for_tasks(hass, entry, client, info.get("last_event_id")),
        f"{DOMAIN}_events_{entry.entry_id}",
    )
    entry.async_create_background_task(
        hass, _async_watch_tasks(hass, entry, client), f"{DOMAIN}_tasks_{entry.entry_id}"
    )
    entry.async_create_background_task(
        hass, _async_watch_ready(hass, entry, client), f"{DOMAIN}_ready_{entry.entry_id}"
    )
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: PiAgentConfigEntry) -> bool:
    """Unload a config entry."""
    if entry.runtime_data.threads is not None:
        await entry.runtime_data.threads.async_save()
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


def _async_follow_traces(hass: HomeAssistant, entry: PiAgentConfigEntry) -> None:
    """Follow the voice devices' trace events (box session, turn, continuation), the notices another integration
    delivered (a reply continues the notice's thread), and changes of the shared tuning."""
    threads = entry.runtime_data.threads

    @callback
    def box_trace(event: Event) -> None:
        data = event.data
        if not (satellite := satellite_key(hass, data.get("satellite"), data.get("device_id"))):
            return
        threads.box_event(satellite, dict(data))
        if data.get("type") == "box.continuation":
            debug.log(hass, entry, f"The speaker went on ({satellite}, {data.get('after_ms')} ms after the end of the turn)", logbook=False)

    @callback
    def notice_trace(event: Event) -> None:
        data = event.data
        if data.get("type") != trace.NOTICE or data.get("source") == "pi_agent" or not data.get("thread"):
            return
        threads.bind_notice(
            data.get("satellite"),
            str(data["thread"]),
            [data.get("conversation_id"), data.get("open_conversation_id")],
        )
        debug.log(
            hass,
            entry,
            f"Notice delivered ({data.get('route')}, {data.get('satellite') or 'no device'}): a reply continues "
            f"thread {data['thread']}",
            logbook=False,
        )

    @callback
    def tuning_updated(event: Event) -> None:
        debug.log(hass, entry, f"Conversation tuning {event.data.get('hash') or ''} in effect", logbook=False)

    entry.async_on_unload(hass.bus.async_listen(trace.EVENT_BOX_TRACE, box_trace))
    entry.async_on_unload(hass.bus.async_listen(trace.EVENT_TRACE, notice_trace))
    entry.async_on_unload(hass.bus.async_listen(tuning.EVENT_TUNING_UPDATED, tuning_updated))


async def _async_listen_for_tasks(
    hass: HomeAssistant,
    entry: PiAgentConfigEntry,
    client: PiBridgeClient,
    last_id: int | None,
) -> None:
    """Follow the bridge's event stream and deliver results of background tasks."""
    backoff = 2
    while True:
        try:
            async for event in client.events(last_id):
                backoff = 2
                if (event_id := event.get("id")) is not None:
                    last_id = event_id
                elif last_id is None and "last_id" in event:
                    last_id = event["last_id"]
                if event.get("t") in ("task_done", "task_failed"):
                    hass.async_create_task(_async_deliver(hass, entry, event))
                elif event.get("t") == "wakeup":
                    hass.async_create_task(_async_wakeup(hass, entry, event))
                elif event.get("t") == "notice":
                    hass.async_create_task(_async_notice(hass, entry, event))
                elif event.get("t") == "hamster":
                    hamsters.handle(hass, entry, event)
        except BridgeAuthError:
            _LOGGER.error("The pi bridge rejected the token; background results are not delivered")
            entry.async_start_reauth(hass)
            return
        except BridgeError as err:
            _LOGGER.debug("%s; reconnecting in %ss", err, backoff)
        await asyncio.sleep(backoff)
        backoff = min(backoff * 2, 60)


async def _async_watch_ready(hass: HomeAssistant, entry: PiAgentConfigEntry, client: PiBridgeClient) -> None:
    """Show "loading" on voice satellites while the assistant starts up (model loading, warm-up) or the bridge
    cannot be reached; tell them once when it is ready."""
    was_ready: bool | None = None
    while True:
        try:
            info = await client.health()
            ready, why = bool(info.get("ready", True)), info.get("loading")
        except BridgeError as err:
            ready, why = False, str(err)
        if not ready:
            # repeated on every check: devices end "loading" by themselves when the refresh stops
            devices = await async_set_loading(hass, True)
            if was_ready is not False:
                debug.log(hass, entry, f"Assistant loading ({why}); told {', '.join(devices) or 'no devices'}")
        elif was_ready is not True:
            devices = await async_set_loading(hass, False)
            debug.log(hass, entry, f"Assistant ready; told {', '.join(devices) or 'no devices'}")
        was_ready = ready
        await asyncio.sleep(READY_CHECK_SECONDS)


async def _async_watch_tasks(
    hass: HomeAssistant, entry: PiAgentConfigEntry, client: PiBridgeClient
) -> None:
    """Every few minutes, check the background tasks in progress. A task the bridge finished without the
    result reaching us (the event stream dropped), or one it no longer knows (it restarted), is delivered
    from here, so the satellite stops showing "working" and says what happened."""
    while True:
        await asyncio.sleep(tuning.seconds(hass, tuning.TASK_CHECK_S, TASK_CHECK_SECONDS))
        for task_id, meta in list(entry.runtime_data.tasks.items()):
            try:
                status = await client.task(task_id)
            except BridgeError as err:
                debug.log(hass, entry, f"Could not check background task {task_id}: {err}", logbook=False)
                continue
            if status is None:
                event = {**meta, "t": "task_failed", "error": "I lost track of it. The pi bridge may have restarted"}
            elif status.get("state") == "running":
                debug.log(
                    hass,
                    entry,
                    f"Background task still running after {status.get('seconds', 0):.0f} s"
                    + (f", now: {status['tool']}" if status.get("tool") else ""),
                    logbook=False,
                )
                continue
            else:
                event = {
                    **meta,
                    "t": f"task_{status.get('state')}",
                    "text": status.get("text"),
                    "error": status.get("error"),
                    "seconds": status.get("seconds"),
                }
            await _async_deliver(hass, entry, {**event, "task_id": task_id})


async def _async_deliver(
    hass: HomeAssistant, entry: PiAgentConfigEntry, event: dict[str, Any]
) -> None:
    """Announce a finished background task on the satellite that asked for it."""
    data = entry.runtime_data
    if (task_id := event.get("task_id")) is not None:
        if task_id in data.delivered:
            return
        data.delivered = [*data.delivered[-49:], task_id]
        data.tasks.pop(task_id, None)
    failed = event.get("t") == "task_failed"
    if failed:
        template = {**DEFAULT_OPTIONS, **entry.options}[CONF_FAILED_MESSAGE]
        text = template.replace("{error}", str(event.get("error") or "unknown error"))
    else:
        text = event.get("text") or "I'm done."
    satellite = event.get("satellite_id")
    hass.bus.async_fire(
        EVENT_TASK_FINISHED,
        {
            "text": text,
            "success": not failed,
            "error": event.get("error"),
            "satellite_id": satellite,
            "device_id": event.get("device_id"),
            "conversation_id": event.get("conversation_id"),
            "session_id": event.get("session_id"),
            "seconds": event.get("seconds"),
        },
    )
    thread = _fire_notice(hass, entry, "task", event, text, success=not failed)
    seconds = event.get("seconds")
    debug.log(
        hass,
        entry,
        f"Background task {'failed' if failed else 'done'}"
        + (f" after {seconds:.0f} s" if isinstance(seconds, (int, float)) else "")
        + f" ({satellite or event.get('device_id') or 'no device'}): {text}"
        + (f" (reason: {event.get('error')})" if failed else ""),
    )
    # The face stops showing "working" (ESPHome devices with a pi_agent_working action)
    if used := await async_set_working(hass, satellite, event.get("device_id"), False):
        debug.log(hass, entry, f"esphome.{used}: working = false", logbook=False)
    if not announce_enabled(hass, entry):
        return
    if await _async_speak(hass, entry, satellite, text, _listen_context(event, "task", text), thread=thread, kind="task"):
        return
    persistent_notification.async_create(hass, text, title=entry.title)


async def _async_speak(
    hass: HomeAssistant,
    entry: PiAgentConfigEntry,
    satellite: str | None,
    text: str,
    listen_context: str | None = None,
    thread: str | None = None,
    kind: str | None = None,
) -> bool:
    """Say the text on the satellite in the voice of the assistant that uses pi. With listen_context, listen for an
    answer afterwards (start a conversation; the context goes to pi as an extra instruction). False when it could
    not be spoken. A reply on that satellite (within conversation.notice_reply_s) continues the thread."""
    if not satellite or (state := hass.states.get(satellite)) is None:
        return False
    data: dict[str, Any] = {"preannounce": False}
    # Speak with the voice of the assistant that uses pi; otherwise the satellite would use the voice of whichever
    # assistant it has selected
    agent_ids = {entry.entry_id} | ({entry.runtime_data.agent_entity_id} - {None})
    pipeline = None
    media_id = None
    try:
        if (pipeline := pi_pipeline(hass, agent_ids)) is not None:
            media_id = tts_media_id(hass, pipeline, text)
    except Exception:  # noqa: BLE001 - fall back to the satellite's own voice
        _LOGGER.warning("Could not prepare the announcement in pi's voice", exc_info=True)
    listen = listen_context is not None and bool(
        int(state.attributes.get("supported_features", 0)) & SATELLITE_START_CONVERSATION
    )
    if listen:
        service = "start_conversation"
        data["start_message"] = text
        data["extra_system_prompt"] = listen_context
        if media_id:
            data["start_media_id"] = media_id
    else:
        service = "announce"
        data["message"] = text
        if media_id:
            data["media_id"] = media_id
    debug.log(
        hass,
        entry,
        f"{'Asking' if listen else 'Announcing'} on {satellite}"
        + (f" with the voice of assistant '{pipeline.name}'" if media_id and pipeline else "")
        + f": {text}",
        logbook=False,
    )
    try:
        await hass.services.async_call(
            "assist_satellite", service, data, target={"entity_id": satellite}, blocking=True
        )
    except Exception:  # noqa: BLE001 - the caller falls back to a notification
        _LOGGER.warning("Could not %s on %s", service, satellite, exc_info=True)
        return False
    if thread:
        entry.runtime_data.threads.bind_notice(satellite, thread)
    trace.fire(hass, trace.NOTICE, kind=kind, route="box", thread=thread, satellite=satellite, listen=listen)
    return True


async def _async_wakeup(hass: HomeAssistant, entry: PiAgentConfigEntry, event: dict[str, Any]) -> None:
    """pi speaks up by itself at a time it set (wakeup_set): on the satellite it was set on, listening for an answer
    when it asks a question, else as a notification."""
    text = str(event.get("text") or event.get("note") or "").strip()
    if not text:
        return
    satellite = event.get("satellite_id")
    hass.bus.async_fire(
        EVENT_WAKEUP,
        {"text": text, "note": event.get("note"), "satellite_id": satellite, "device_id": event.get("device_id")},
    )
    debug.log(hass, entry, f"Wake-up ({satellite or event.get('device_id') or 'no device'}): {text}")
    thread = _fire_notice(hass, entry, "wakeup", event, text)
    if not announce_enabled(hass, entry):
        return
    context = None
    if _expects_answer(event, text):
        context = (
            f"You just spoke up by yourself, at a time you had set (your note: {event.get('note')}), "
            f"and said: {text}"
        )
    if await _async_speak(hass, entry, satellite, text, context, thread=thread, kind="wakeup"):
        return
    persistent_notification.async_create(hass, text, title=entry.title)


NOTICE_FIELDS = (
    "conversation_id",
    "open_conversation_id",
    "session_id",
    "satellite_id",
    "device_id",
    "person",
    "to",
    "from",
    "quiet_s",
    "note",
    "display",
    "title",
    "prompt",
    "started_by",
    "thread",
    "expects_answer",
)


def _expects_answer(event: dict[str, Any], text: str) -> bool:
    """The bridge's verdict (expects_answer); from an older bridge, a wake-up's question."""
    if event.get("expects_answer") is not None:
        return bool(event["expects_answer"])
    return event.get("t") == "wakeup" and text.rstrip().endswith("?")


def _listen_context(event: dict[str, Any], kind: str, text: str) -> str | None:
    """With a notice that expects an answer: the extra instruction for the conversation that listens for it."""
    if not _expects_answer(event, text):
        return None
    return f"You just spoke up by yourself ({kind}) and said: {text}"


def _fire_notice(
    hass: HomeAssistant,
    entry: PiAgentConfigEntry,
    kind: str,
    event: dict[str, Any],
    text: str,
    success: bool = True,
) -> str | None:
    """One event for everything the assistant says by itself, whatever the bridge called it. With its thread (the
    bridge's, else the thread of its conversation), whose conversations it remembers. Returns the thread."""
    threads = entry.runtime_data.threads
    thread = event.get("thread") or threads.thread_of(event.get("conversation_id")) or threads.thread_of(
        event.get("open_conversation_id")
    )
    if thread:
        event = {**event, "thread": thread}
        # a reply in the notice's conversation (a page opening open_conversation_id) continues the thread
        threads.bind_notice(None, str(thread), [event.get("conversation_id"), event.get("open_conversation_id")])
    data: dict[str, Any] = {"kind": kind, "text": text, "success": success}
    data.update({k: event.get(k) for k in NOTICE_FIELDS if event.get(k) is not None})
    if kind == "wakeup" and event.get("wakeup_id"):
        data["ref"] = event["wakeup_id"]
    elif event.get("ref"):
        data["ref"] = event["ref"]
    hass.bus.async_fire(EVENT_NOTICE, data)
    return str(thread) if thread else None


async def _async_notice(hass: HomeAssistant, entry: PiAgentConfigEntry, event: dict[str, Any]) -> None:
    """A notice of a kind without a delivery of its own (a hamster, a prompt run from outside, a message passed on): the event,
    and with "announce", spoken on its satellite or else a persistent notification."""
    text = str(event.get("text") or "").strip()
    if not text:
        return
    kind = str(event.get("kind") or "notice")
    thread = _fire_notice(hass, entry, kind, event, text)
    satellite = event.get("satellite_id")
    debug.log(hass, entry, f"Notice, {kind} ({satellite or event.get('to') or event.get('person') or 'no one'}): {text}")
    if not announce_enabled(hass, entry):
        return
    if kind != "message" and await _async_speak(
        hass, entry, satellite, text, _listen_context(event, kind, text), thread=thread, kind=kind
    ):
        return
    title = f"{entry.title}: message for {event['to']}" if kind == "message" and event.get("to") else entry.title
    if kind == "prompt" and event.get("title"):
        title = f"{entry.title}: {event['title']}"
    persistent_notification.async_create(hass, str(event.get("display") or text), title=title)
