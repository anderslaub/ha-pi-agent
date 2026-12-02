"""Conversation agent backed by pi."""

from __future__ import annotations

from collections.abc import AsyncGenerator
import logging
import time
from typing import Any, Literal

from homeassistant.components import conversation
from homeassistant.const import MATCH_ALL
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import TemplateError
from homeassistant.helpers import intent, llm, template
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import PiAgentConfigEntry, debug, trace, tuning
from .client import BridgeError, PiBridgeClient
from .const import (
    CONF_BUDGET,
    CONF_BUSY_MESSAGE,
    CONF_DETACH_MESSAGE,
    CONF_MEDIA_PLAYERS,
    CONF_NOISE_FILTER,
    CONF_PROMPT,
    CONF_RESET_HOURS,
    CONF_SESSION_MODE,
    CONF_WORKSPACE,
    DEFAULT_OPTIONS,
    DOMAIN,
    EVENT_TASK_STARTED,
    NOISE_RETRY_SECONDS,
    SESSION_PER_DEVICE,
)
from .satellite import (
    DISMISS,
    END,
    LISTEN,
    RESUME_SPEAKING,
    STOP_SPEAKING,
    async_control,
    async_set_working,
    media_now,
)
from .threads import WHY_NEW, person_of, satellite_key

_LOGGER = logging.getLogger(__name__)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: PiAgentConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Set up the conversation entity."""
    async_add_entities([PiAgentConversationEntity(entry)])


class PiAgentConversationEntity(
    conversation.ConversationEntity, conversation.AbstractConversationAgent
):
    """A conversation agent that hands the conversation to pi."""

    _attr_has_entity_name = True
    _attr_name = None
    _attr_supports_streaming = True

    def __init__(self, entry: PiAgentConfigEntry) -> None:
        """Initialize."""
        self.entry = entry
        self._attr_unique_id = entry.entry_id
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            name=entry.title,
            manufacturer="pi",
            model="pi va-bridge",
            entry_type=DeviceEntryType.SERVICE,
        )

    @property
    def supported_languages(self) -> list[str] | Literal["*"]:
        """Return a list of supported languages."""
        return MATCH_ALL

    async def async_added_to_hass(self) -> None:
        """When entity is added to Home Assistant."""
        await super().async_added_to_hass()
        self.entry.runtime_data.agent_entity_id = self.entity_id
        conversation.async_set_agent(self.hass, self.entry, self)

    async def async_will_remove_from_hass(self) -> None:
        """When entity will be removed from Home Assistant."""
        conversation.async_unset_agent(self.hass, self.entry)
        await super().async_will_remove_from_hass()

    def _build_request(
        self, user_input: conversation.ConversationInput, chat_log: conversation.ChatLog
    ) -> dict[str, Any]:
        options = {**DEFAULT_OPTIONS, **self.entry.options}
        instructions: list[str] = []
        if prompt := options[CONF_PROMPT]:
            instructions.append(
                template.Template(prompt, self.hass).async_render(
                    {"ha_name": self.hass.config.location_name}, parse_result=False
                )
            )
        if user_input.extra_system_prompt:
            instructions.append(user_input.extra_system_prompt)

        request: dict[str, Any] = {
            "text": user_input.text,
            "language": user_input.language,
            "conversation_id": chat_log.conversation_id,
            "device_id": user_input.device_id,
            "satellite_id": user_input.satellite_id,
            "instructions": "\n\n".join(instructions),
            # the shared tuning's answer.budget_s, else the option
            "budget_s": _number(tuning.get(self.hass, tuning.BUDGET_S, options[CONF_BUDGET])),
            "detach_message": options[CONF_DETACH_MESSAGE],
            "busy_message": options[CONF_BUSY_MESSAGE],
            # the assistant's sense of time (the bridge host often runs UTC)
            "time_zone": self.hass.config.time_zone,
        }
        if options[CONF_SESSION_MODE] == SESSION_PER_DEVICE:
            # One long-running pi session per device, started fresh after a quiet period
            source = user_input.device_id or user_input.satellite_id or "default"
            request["session_key"] = f"device:{source}"
            request["reset_after_s"] = int(float(options[CONF_RESET_HOURS]) * 3600)
        else:
            # the thread's session (set in _add_thread); HA's own id only if no thread could be chosen
            request["session_key"] = f"conversation:{chat_log.conversation_id}"
        if workspace := options[CONF_WORKSPACE]:
            request["cwd"] = workspace
        if options[CONF_NOISE_FILTER]:
            self._add_screening(request, user_input, chat_log)
        if user_input.satellite_id or user_input.device_id:
            # what may be making sound in the house, so an unknown voice can be told from the TV or the radio
            media = media_now(
                self.hass, list(options[CONF_MEDIA_PLAYERS] or []), user_input.satellite_id, user_input.device_id
            )
            if media is not None:
                request["media"] = media
        return request

    def _add_thread(
        self,
        request: dict[str, Any],
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
        user_name: str | None = None,
    ) -> _Where:
        """Choose the request's thread (threads.py): it decides the agent's session. With the trace ids, and the
        continuation flag when the device said the speaker went on."""
        threads = self.entry.runtime_data.threads
        satellite = satellite_key(self.hass, user_input.satellite_id, user_input.device_id)
        person = person_of(user_input.text, user_name)
        thread, why, check = threads.resolve(satellite, chat_log.conversation_id, person)
        if check:
            # a new wake word, the voice not recognised: the conversation goes on, and the agent checks who it is
            request["voice_check"] = {"expected": check.title()}
        where = _Where(thread, satellite, chat_log.conversation_id)
        request["thread"] = thread
        if request["session_key"].startswith("conversation:"):
            request["session_key"] = f"thread:{thread}"
        ids = threads.trace_ids(satellite)
        request["trace"] = {
            "thread": thread,
            "conversation_id": chat_log.conversation_id,
            "satellite": satellite,
            **ids,
            "tuning": tuning.tuning_hash(self.hass),
        }
        request["trace"] = {k: v for k, v in request["trace"].items() if v is not None}
        # the bridge reads the device and the box's ids at the top level too (its agent.turn trace event)
        if satellite:
            request["satellite"] = satellite
        request.update(ids)
        trace.fire(
            self.hass,
            trace.THREAD,
            thread=thread,
            new=why == WHY_NEW,
            why=why,
            conversation_id=chat_log.conversation_id,
            satellite=satellite,
            session=request["session_key"],
            person=person,
            voice_check=check,
            **ids,
        )
        while_speaking = threads.take_while_speaking(satellite)
        if (continued := threads.take_continuation(satellite)) is not None:
            request["continuation"] = True
            trace.fire(
                self.hass,
                trace.CONTINUATION,
                thread=thread,
                conversation_id=chat_log.conversation_id,
                satellite=satellite,
                after_ms=continued.get("after_ms"),
                **ids,
            )
        elif while_speaking:
            # said over the assistant's voice: the bridge weighs what it meant (stop_meaning)
            request["while_speaking"] = True
        return where

    async def _user_name(self, user_input: conversation.ConversationInput) -> str | None:
        """The name of the Home Assistant user who sent it (the app, a dashboard, the Kattio page). Voice devices
        and automations have no user."""
        user_id = user_input.context.user_id
        if not user_id:
            return None
        user = await self.hass.auth.async_get_user(user_id)
        if user is None or user.system_generated or not user.name:
            return None
        return user.name

    def _add_screening(
        self,
        request: dict[str, Any],
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
    ) -> None:
        """Noise filter (voice devices only): have the bridge check whether the text was meant for the assistant.

        Screened are the first text of a conversation (the voice device starts a new conversation per wake word)
        and the answer to a remark about background noise. Follow-ups of a real conversation are not.
        """
        if not (user_input.satellite_id or user_input.device_id):
            return
        noise = self.entry.runtime_data.noise
        now = time.monotonic()
        retry_s = tuning.seconds(self.hass, tuning.NOISE_RETRY_S, NOISE_RETRY_SECONDS)
        for conv_id in [c for c, n in noise.items() if now - n["at"] > retry_s]:
            del noise[conv_id]
        if previous := noise.pop(chat_log.conversation_id, None):
            request["screen"] = "retry"
            request["screen_previous"] = {"heard": previous["heard"], "said": previous["said"]}
        elif not any(isinstance(c, conversation.AssistantContent) for c in chat_log.content):
            request["screen"] = "first"

    async def _async_handle_message(
        self,
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
    ) -> conversation.ConversationResult:
        """Send the message to pi and stream the spoken reply into the chat log."""
        client = self.entry.runtime_data.client
        try:
            request = self._build_request(user_input, chat_log)
        except TemplateError as err:
            return _error_result(user_input, chat_log, f"Sorry, I had a problem with my template: {err}")
        name = await self._user_name(user_input)
        where = self._add_thread(request, user_input, chat_log, name)
        if name:
            # who is writing (or talking in the Home Assistant app): the assistant can't tell from the words
            request["user"] = {"name": name}

        source = user_input.satellite_id or user_input.device_id or "text"
        debug.log(self.hass, self.entry, f"Heard ({source}): {user_input.text}")
        if request.get("screen"):
            debug.log(self.hass, self.entry, f"Noise check ({source}): {request['screen']}", logbook=False)
        turn = _Turn()
        try:
            async for _content in chat_log.async_add_delta_content_stream(
                self.entity_id, self._transform_stream(client, request, user_input, turn)
            ):
                pass
        except BridgeError as err:
            _LOGGER.error("pi bridge error: %s", err)
            debug.log(self.hass, self.entry, f"Error ({source}): {err}")
            return _error_result(user_input, chat_log, f"Sorry, there was a problem with pi: {err}")
        finally:
            if turn.tools:
                debug.log(self.hass, self.entry, f"pi used ({source}): {'; '.join(turn.tools)}", logbook=False)

        self.entry.runtime_data.threads.touch(where.satellite, where.conversation_id, where.thread)
        if turn.screened:
            return await self._screened_result(user_input, chat_log, turn, source, where)

        if debug.enabled(self.entry):
            debug.log(self.hass, self.entry, f"Timing ({source}): {debug.timing_summary(turn.timeline())}")
            debug.log(
                self.hass,
                self.entry,
                f"Text stream ({source}): {debug.text_stream(turn.texts)}",
                logbook=False,
            )
        debug.log(
            self.hass,
            self.entry,
            f"pi answered ({source}){' and works on in the background' if turn.detached else ''}: "
            f"{''.join(turn.reply).strip()}",
        )
        if isinstance(chat_log.content[-1], conversation.AssistantContent):
            result = conversation.async_get_result_from_chat_log(user_input, chat_log)
        elif turn.control:
            # a control verdict without words (be quiet and listen, or stop)
            response = intent.IntentResponse(language=user_input.language)
            response.async_set_speech("")
            result = conversation.ConversationResult(response=response, conversation_id=chat_log.conversation_id)
        else:
            return _error_result(user_input, chat_log, "Sorry, pi did not answer.")
        control = turn.control
        if turn.end or control == END:
            # The person ended the conversation ("thanks, that's all"): the reply, then no more listening
            used = await self._control(user_input, where, END)
            debug.log(
                self.hass,
                self.entry,
                f"The speaker ended the conversation ({source}){f' (esphome.{used})' if used else ''}",
            )
            return self._after_answer(result, where, False, "end", control)
        if control == LISTEN:
            # Be quiet and listen (what "stop" meant): the device listens again by itself when it can
            used = await self._control(user_input, where, LISTEN)
            return self._after_answer(result, where, not used, "listen", control)
        if control in (STOP_SPEAKING, RESUME_SPEAKING):
            await self._control(user_input, where, control)
        # Multi-turn always: the device listens again after every answer (also when the work goes on in the
        # background); saying nothing ends it
        return self._after_answer(result, where, True, "detached" if turn.detached else "answered", control)

    async def _control(self, user_input: conversation.ConversationInput, where: _Where, command: str) -> str | None:
        """Send a control command to the voice device (conversation_control, or the older pi_agent_* action)."""
        used = await async_control(self.hass, user_input.satellite_id, user_input.device_id, command)
        trace.fire(
            self.hass,
            trace.CONTROL,
            command=command,
            action=f"esphome.{used}" if used else None,
            sent=used is not None,
            thread=where.thread,
            conversation_id=where.conversation_id,
            satellite=where.satellite,
        )
        return used

    def _after_answer(
        self,
        result: conversation.ConversationResult,
        where: _Where,
        listen: bool,
        why: str,
        control: str | None = None,
    ) -> conversation.ConversationResult:
        result.continue_conversation = listen
        trace.fire(
            self.hass,
            trace.AFTER_ANSWER,
            thread=where.thread,
            conversation_id=where.conversation_id,
            satellite=where.satellite,
            continue_conversation=listen,
            why=why,
            control=control,
        )
        return result

    async def _screened_result(
        self,
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
        turn: _Turn,
        source: str,
        where: _Where,
    ) -> conversation.ConversationResult:
        """The text was background noise: say the remark and listen, listen without a word, or end quietly."""
        response = intent.IntentResponse(language=user_input.language)
        remark = "".join(turn.reply).strip()
        if debug.enabled(self.entry):
            debug.log(self.hass, self.entry, f"Timing ({source}): {debug.timing_summary(turn.timeline())}")
        if turn.screened in ("noise", "listen"):
            # Whatever is heard next in this conversation is screened too: someone pi knows gets through
            self.entry.runtime_data.noise[chat_log.conversation_id] = {
                "at": time.monotonic(),
                "heard": user_input.text,
                "said": remark if turn.screened == "noise" else "",
            }
        if turn.screened == "noise":
            debug.log(self.hass, self.entry, f"Background noise? ({source}) pi said: {remark}")
            response.async_set_speech(remark)
            return self._after_answer(
                conversation.ConversationResult(response=response, conversation_id=chat_log.conversation_id),
                where,
                True,
                "noise",
            )
        if turn.screened == "listen":
            # Nothing to say: the device listens again by itself (an empty reply ends a pipeline run for good)
            used = await self._control(user_input, where, LISTEN)
            debug.log(
                self.hass,
                self.entry,
                f"Background noise? ({source}) pi stays quiet and "
                f"{f'listens (esphome.{used})' if used else 'the conversation ends (no listen action on the device)'}",
            )
            response.async_set_speech("")
            return self._after_answer(
                conversation.ConversationResult(response=response, conversation_id=chat_log.conversation_id),
                where,
                False,
                "noise_listen",
            )
        # Noise again: stop listening without a word (and end the device's own chat mode, if it has one)
        used = await self._control(user_input, where, DISMISS)
        debug.log(
            self.hass,
            self.entry,
            f"Background noise again ({source}): conversation ended quietly"
            f"{f' (esphome.{used})' if used else ''}",
        )
        response.async_set_speech("")
        return self._after_answer(
            conversation.ConversationResult(response=response, conversation_id=chat_log.conversation_id),
            where,
            False,
            "noise_dismiss",
        )

    async def _transform_stream(
        self,
        client: PiBridgeClient,
        request: dict[str, Any],
        user_input: conversation.ConversationInput,
        turn: _Turn,
    ) -> AsyncGenerator[conversation.AssistantContentDeltaDict]:
        """Turn bridge events into chat log deltas: spoken text as content, tool use as thinking."""
        yield {"role": "assistant"}
        spoke = False
        async for event in client.turn(request):
            kind = event.get("t")
            if kind in ("done", "detached"):
                turn.bridge = event.get("timing") or {}
                if kind == "done" and event.get("screened"):
                    turn.screened = str(event["screened"])
                if kind == "done" and event.get("end"):
                    turn.end = True
                if kind == "done" and event.get("control"):
                    # what the bridge decided was meant (stop_meaning): stop_speaking, resume_speaking, listen, end
                    turn.control = str(event["control"])
            if kind == "text":
                if text := event.get("d"):
                    spoke = spoke or bool(text.strip())
                    turn.reply.append(text)
                    turn.texts.append((turn.elapsed(), text))
                    yield {"content": text}
            elif kind == "activity":
                turn.tools.append(str(event.get("d")))
                delta: conversation.AssistantContentDeltaDict = {"thinking_content": f"{event.get('d')}\n"}
                if spoke:
                    # pi works on after saying something ("Let me check."): an (external, pi's own) tool call
                    # is what makes the voice pipeline start speaking what was said so far, instead of
                    # waiting for 60 characters, which would only come with the answer after the work
                    delta["tool_calls"] = [
                        llm.ToolInput(tool_name="pi", tool_args={"activity": str(event.get("d"))}, external=True)
                    ]
                yield delta
            elif kind == "detached":
                text = event.get("d") or ""
                turn.detached = True
                turn.reply.append(f" {text}" if spoke else text)
                if task_id := event.get("task_id"):
                    # checked every few minutes until its result is delivered
                    self.entry.runtime_data.tasks[task_id] = {
                        "satellite_id": user_input.satellite_id,
                        "device_id": user_input.device_id,
                        "conversation_id": request.get("conversation_id"),
                        "session_id": event.get("session_id"),
                        "thread": request.get("thread"),
                    }
                # pi carries on in the background: the voice device can show that (instead of waiting for
                # an answer), until the result is announced
                self.hass.bus.async_fire(
                    EVENT_TASK_STARTED,
                    {
                        "satellite_id": user_input.satellite_id,
                        "device_id": user_input.device_id,
                        "conversation_id": request.get("conversation_id"),
                        "thread": request.get("thread"),
                    },
                )
                if used := await async_set_working(
                    self.hass, user_input.satellite_id, user_input.device_id, True
                ):
                    debug.log(self.hass, self.entry, f"esphome.{used}: working = true", logbook=False)
                yield {"content": f" {text}" if spoke else text}
            elif kind == "error":
                raise BridgeError(event.get("message") or "unknown error")


class _Turn:
    """What happened in one turn, for debug mode."""

    def __init__(self) -> None:
        self.started = time.monotonic()
        self.reply: list[str] = []
        self.tools: list[str] = []
        self.detached = False
        # the person ended the conversation (the bridge's end check): no more listening after this reply
        self.end = False
        # noise filter verdict from the bridge: "noise" (a remark was made), "listen" (nothing said, listen on)
        # or "dismiss" (end quietly)
        self.screened: str | None = None
        # a control command for the voice device from the bridge's final answer (stop_speaking, resume_speaking,
        # listen, end)
        self.control: str | None = None
        # (seconds since the request, text) as each piece arrived from the bridge
        self.texts: list[tuple[float, str]] = []
        # the bridge's own timing (ms since it got the request), from its done/detached event
        self.bridge: dict[str, Any] = {}

    def elapsed(self) -> float:
        return time.monotonic() - self.started

    def timeline(self) -> dict[str, Any]:
        return {"total": self.elapsed(), "texts": [t for t, _ in self.texts], "bridge": self.bridge}


class _Where:
    """Where a request came from and which thread it went to."""

    def __init__(self, thread: str, satellite: str | None, conversation_id: str) -> None:
        self.thread = thread
        self.satellite = satellite
        self.conversation_id = conversation_id


def _number(value: Any) -> Any:
    """A whole float as an int (15.0 -> 15), for the request."""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def _error_result(
    user_input: conversation.ConversationInput,
    chat_log: conversation.ChatLog,
    message: str,
) -> conversation.ConversationResult:
    response = intent.IntentResponse(language=user_input.language)
    response.async_set_error(intent.IntentResponseErrorCode.UNKNOWN, message)
    return conversation.ConversationResult(
        response=response, conversation_id=chat_log.conversation_id
    )
