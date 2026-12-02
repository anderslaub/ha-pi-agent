"""Threads, continuation, control commands, tuning and trace events of the voice layer (roadmap iteration 1, WP4)."""

import asyncio

from homeassistant.components import conversation
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import Context, HomeAssistant
from homeassistant.helpers import device_registry as dr, entity_registry as er

from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_capture_events,
    async_mock_service,
)

import custom_components.pi_agent.threads as threads_mod
from custom_components.pi_agent.const import EVENT_NOTICE, SATELLITE_START_CONVERSATION

AGENT = "conversation.pi_agent"
SATELLITE = "assist_satellite.kattio_box_1"


async def _say(hass, text, conversation_id=None, **kwargs):
    return await conversation.async_converse(hass, text, conversation_id, Context(), agent_id=AGENT, **kwargs)


async def _settle(hass, done=lambda: False):
    for _ in range(50):
        await asyncio.sleep(0.05)
        await hass.async_block_till_done()
        if done():
            return


def _box(hass: HomeAssistant, name: str = "kattio-box-1", object_id: str = "kattio_box_1") -> str:
    """An ESPHome voice box with its assist_satellite entity; returns the device id."""
    esphome_entry = MockConfigEntry(domain="esphome", data={"device_name": name})
    esphome_entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=esphome_entry.entry_id, identifiers={("esphome", name)}
    )
    er.async_get(hass).async_get_or_create(
        "assist_satellite", "esphome", f"{name}-sat", device_id=device.id, suggested_object_id=object_id
    )
    return device.id


class Clock:
    def __init__(self, monkeypatch) -> None:
        self.now = 1_000_000.0
        monkeypatch.setattr(threads_mod, "_now", lambda: self.now)


async def test_rewake_continues_the_thread_within_the_window(
    hass: HomeAssistant, bridge, setup_entry, monkeypatch
) -> None:
    clock = Clock(monkeypatch)
    traces = async_capture_events(hass, "conversation_trace")
    first = await _say(hass, "hi", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]
    assert bridge.turns[-1]["session_key"] == f"thread:{thread}"
    # a follow-up in the same Home Assistant conversation
    await _say(hass, "and then", first.conversation_id, satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread

    # a new wake word (a new Home Assistant conversation) 100 s later: the same thread
    clock.now += 100
    second = await _say(hass, "one more thing", satellite_id=SATELLITE)
    assert second.conversation_id != first.conversation_id
    assert bridge.turns[-1]["thread"] == thread
    assert bridge.turns[-1]["session_key"] == f"thread:{thread}"

    # 121 s later: a new thread
    clock.now += 121
    await _say(hass, "hello again", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] != thread

    whys = [e.data["why"] for e in traces if e.data["type"] == "voice.thread"]
    assert whys == ["new", "conversation", "rewake", "new"]
    assert all(e.data["satellite"] == SATELLITE for e in traces if e.data["type"] == "voice.thread")


async def test_typed_chat_keeps_its_thread_per_conversation(hass: HomeAssistant, bridge, setup_entry) -> None:
    first = await _say(hass, "hi", "kattio-123-abc")
    thread = bridge.turns[-1]["thread"]
    await _say(hass, "and", first.conversation_id)
    assert bridge.turns[-1]["thread"] == thread
    # another conversation (no device: no rewake)
    await _say(hass, "hi", "kattio-456-def")
    assert bridge.turns[-1]["thread"] != thread
    assert "satellite" not in bridge.turns[-1]["trace"]


async def test_reply_to_a_notice_kattio_delivered_continues_its_thread(
    hass: HomeAssistant, bridge, setup_entry, monkeypatch
) -> None:
    clock = Clock(monkeypatch)
    await _say(hass, "hi", satellite_id=SATELLITE)
    own = bridge.turns[-1]["thread"]

    # the Kattio integration delivered a notice of another thread on the box
    hass.bus.async_fire(
        "conversation_trace",
        {"type": "notice", "thread": "t-0123456789ab", "satellite": SATELLITE, "route": "box", "listen": True,
         "kind": "hamster"},
    )
    await hass.async_block_till_done()
    clock.now += 200  # past the re-wake window, within notice_reply_s
    await _say(hass, "yes, more please", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == "t-0123456789ab"
    assert bridge.turns[-1]["session_key"] == "thread:t-0123456789ab"
    assert bridge.turns[-1]["thread"] != own

    # a notice whose reply window has passed: a new thread
    hass.bus.async_fire(
        "conversation_trace", {"type": "notice", "thread": "t-ffffffffffff", "satellite": SATELLITE, "route": "box"}
    )
    await hass.async_block_till_done()
    clock.now += 301
    await _say(hass, "hm?", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] not in ("t-ffffffffffff", "t-0123456789ab")


async def test_notice_carries_its_thread_and_its_conversation_continues_it(
    hass: HomeAssistant, bridge, setup_entry
) -> None:
    notices = async_capture_events(hass, EVENT_NOTICE)
    result = await _say(hass, "research cats", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]

    # an older bridge: no thread on the event; the thread of its conversation goes along
    await bridge.events.put(
        {"t": "task_done", "id": 1, "text": "Done.", "conversation_id": result.conversation_id}
    )
    # the bridge's own thread, with an id to open the conversation with
    await bridge.events.put(
        {"t": "notice", "id": 2, "kind": "hamster", "text": "Cats sleep.", "thread": "t-aaaaaaaaaaaa",
         "conversation_id": "pi-x", "open_conversation_id": "pi-open-1"}
    )
    await _settle(hass, lambda: len(notices) >= 2)
    by_kind = {n.data["kind"]: n.data for n in notices}
    assert by_kind["task"]["thread"] == thread
    assert by_kind["hamster"]["thread"] == "t-aaaaaaaaaaaa"

    # the page answers in the notice's conversation: the same thread
    await _say(hass, "nice", "pi-open-1")
    assert bridge.turns[-1]["thread"] == "t-aaaaaaaaaaaa"


async def test_announce_is_off_while_kattio_delivers(hass: HomeAssistant, bridge, setup_entry) -> None:
    from homeassistant.components.persistent_notification import _async_get_or_create_notifications

    announce = async_mock_service(hass, "assist_satellite", "announce")
    notices = async_capture_events(hass, EVENT_NOTICE)
    hass.states.async_set(SATELLITE, "idle")
    kattio = MockConfigEntry(domain="kattio", state=ConfigEntryState.LOADED)
    kattio.add_to_hass(hass)

    await bridge.events.put({"t": "task_done", "id": 1, "satellite_id": SATELLITE, "text": "Done."})
    await bridge.events.put({"t": "notice", "id": 2, "kind": "prompt", "text": "Hi."})
    await _settle(hass, lambda: len(notices) >= 2)
    await _settle(hass)
    assert not announce
    assert not _async_get_or_create_notifications(hass)

    # "on" announces anyway
    hass.config_entries.async_update_entry(setup_entry, options={**setup_entry.options, "announce": "on"})
    await bridge.events.put({"t": "task_done", "id": 3, "satellite_id": SATELLITE, "text": "Done again."})
    await _settle(hass, lambda: bool(announce))
    assert announce[0].data["message"] == "Done again."


async def test_old_announce_option_values(hass: HomeAssistant) -> None:
    from custom_components.pi_agent.announce import announce_mode

    assert announce_mode(True) == "auto"
    assert announce_mode(None) == "auto"
    assert announce_mode(False) == "off"
    assert announce_mode("on") == "on"


async def test_notice_that_expects_an_answer_listens_in_its_thread(
    hass: HomeAssistant, bridge, setup_entry, monkeypatch
) -> None:
    clock = Clock(monkeypatch)
    start = async_mock_service(hass, "assist_satellite", "start_conversation")
    announce = async_mock_service(hass, "assist_satellite", "announce")
    traces = async_capture_events(hass, "conversation_trace")
    hass.states.async_set(SATELLITE, "idle", {"supported_features": SATELLITE_START_CONVERSATION})

    await bridge.events.put(
        {"t": "notice", "id": 1, "kind": "hamster", "text": "Here is the news. Want more?", "expects_answer": True,
         "satellite_id": SATELLITE, "thread": "t-bbbbbbbbbbbb"}
    )
    await _settle(hass, lambda: bool(start))
    assert start[0].data["start_message"] == "Here is the news. Want more?"
    assert not announce
    [notice] = [e.data for e in traces if e.data["type"] == "notice"]
    assert notice["thread"] == "t-bbbbbbbbbbbb" and notice["listen"] is True and notice["route"] == "box"

    clock.now += 250
    await _say(hass, "not really", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == "t-bbbbbbbbbbbb"

    # expects_answer false: announced, even with a question mark
    await bridge.events.put(
        {"t": "notice", "id": 2, "kind": "hamster", "text": "Shall I? I did.", "expects_answer": False,
         "satellite_id": SATELLITE}
    )
    await _settle(hass, lambda: bool(announce))
    assert len(start) == 1


async def test_continuation_flag_from_the_box(hass: HomeAssistant, bridge, setup_entry, monkeypatch) -> None:
    clock = Clock(monkeypatch)
    device_id = _box(hass)
    traces = async_capture_events(hass, "conversation_trace")

    hass.bus.async_fire(
        "esphome.conversation_trace",
        {"type": "box.listen", "device_id": device_id, "box_session": "9f3a21c0", "turn": 3},
    )
    await hass.async_block_till_done()
    await _say(hass, "turn on the", satellite_id=SATELLITE)
    sent = bridge.turns[-1]
    assert "continuation" not in sent
    assert sent["trace"]["box_session"] == "9f3a21c0" and sent["trace"]["turn"] == 3
    assert sent["trace"]["satellite"] == SATELLITE

    hass.bus.async_fire(
        "esphome.conversation_trace",
        {"type": "box.continuation", "device_id": device_id, "box_session": "9f3a21c0", "turn": 3, "after_ms": 900},
    )
    await hass.async_block_till_done()
    clock.now += 5
    await _say(hass, "living room lights", satellite_id=SATELLITE)
    assert bridge.turns[-1]["continuation"] is True
    [cont] = [e.data for e in traces if e.data["type"] == "voice.continuation"]
    assert cont["after_ms"] == 900 and cont["satellite"] == SATELLITE
    # taken once
    await _say(hass, "please", satellite_id=SATELLITE)
    assert "continuation" not in bridge.turns[-1]

    # too late: turn.continue_window_s (2) + 10 s
    hass.bus.async_fire("esphome.conversation_trace", {"type": "box.continuation", "device_id": device_id})
    await hass.async_block_till_done()
    clock.now += 13
    await _say(hass, "hello", satellite_id=SATELLITE)
    assert "continuation" not in bridge.turns[-1]


async def test_said_over_the_voice_and_top_level_ids(hass: HomeAssistant, bridge, setup_entry, monkeypatch) -> None:
    clock = Clock(monkeypatch)
    device_id = _box(hass)
    hass.bus.async_fire(
        "esphome.conversation_trace",
        {"type": "box.listen", "device_id": device_id, "box_session": "9f3a21c0", "turn": 2},
    )
    hass.bus.async_fire(
        "esphome.conversation_trace",
        {"type": "box.speak", "state": "ducked", "why": "stop", "device_id": device_id},
    )
    await hass.async_block_till_done()
    await _say(hass, "stop", satellite_id=SATELLITE)
    sent = bridge.turns[-1]
    assert sent["while_speaking"] is True
    assert sent["satellite"] == SATELLITE and sent["box_session"] == "9f3a21c0" and sent["turn"] == 2
    # taken once
    await _say(hass, "and the lights", satellite_id=SATELLITE)
    assert "while_speaking" not in bridge.turns[-1]
    # too late: turn.end.max_turn_s (30) + 10 s
    hass.bus.async_fire(
        "esphome.conversation_trace", {"type": "box.speak", "state": "ducked", "device_id": device_id}
    )
    await hass.async_block_till_done()
    clock.now += 41
    await _say(hass, "hello", satellite_id=SATELLITE)
    assert "while_speaking" not in bridge.turns[-1]


async def test_control_commands_go_to_conversation_control(hass: HomeAssistant, bridge, setup_entry) -> None:
    device_id = _box(hass)
    control = async_mock_service(hass, "esphome", "kattio_box_1_conversation_control")
    old_end = async_mock_service(hass, "esphome", "kattio_box_1_pi_agent_end")
    traces = async_capture_events(hass, "conversation_trace")

    bridge.script = [{"t": "text", "d": "Okay."}, {"t": "done", "control": "stop_speaking"}]
    result = await _say(hass, "stop", device_id=device_id)
    assert [c.data for c in control] == [{"command": "stop_speaking"}]
    assert result.continue_conversation is True

    bridge.script = [{"t": "done", "control": "listen"}]
    result = await _say(hass, "stop, wait", device_id=device_id)
    assert control[-1].data == {"command": "listen"}
    assert result.continue_conversation is False  # the box listens by itself

    bridge.script = [{"t": "text", "d": "Bye."}, {"t": "done", "control": "end"}]
    result = await _say(hass, "stop, that's all", device_id=device_id)
    assert control[-1].data == {"command": "end"}
    assert result.continue_conversation is False

    # the bridge's end check: end, the same way
    bridge.script = [{"t": "text", "d": "Night."}, {"t": "done", "end": True}]
    await _say(hass, "good night", device_id=device_id)
    assert control[-1].data == {"command": "end"}
    assert not old_end

    # a detached task: working
    bridge.script = [{"t": "detached", "d": "On it."}]
    await _say(hass, "research", device_id=device_id)
    assert control[-1].data == {"command": "working"}

    sent = [e.data for e in traces if e.data["type"] == "voice.control"]
    assert [s["command"] for s in sent] == ["stop_speaking", "listen", "end", "end"]
    assert all(s["action"] == "esphome.kattio_box_1_conversation_control" for s in sent)
    after = [e.data for e in traces if e.data["type"] == "voice.after_answer"]
    assert [(a["continue_conversation"], a["why"]) for a in after] == [
        (True, "answered"), (False, "listen"), (False, "end"), (False, "end"), (True, "detached")
    ]


async def test_control_falls_back_to_the_old_actions(hass: HomeAssistant, bridge, setup_entry) -> None:
    device_id = _box(hass)
    listen = async_mock_service(hass, "esphome", "kattio_box_1_pi_agent_listen")
    dismiss = async_mock_service(hass, "esphome", "kattio_box_1_pi_agent_dismiss")
    working = async_mock_service(hass, "esphome", "kattio_box_1_pi_agent_working")

    bridge.script = [{"t": "done", "control": "listen"}]
    await _say(hass, "stop", device_id=device_id)
    assert len(listen) == 1
    # without pi_agent_end, end uses pi_agent_dismiss
    bridge.script = [{"t": "done", "control": "end"}]
    await _say(hass, "that's all", device_id=device_id)
    assert len(dismiss) == 1
    # no fallback for stop_speaking: nothing is called, the conversation goes on
    bridge.script = [{"t": "text", "d": "Sure."}, {"t": "done", "control": "stop_speaking"}]
    result = await _say(hass, "stop", device_id=device_id)
    assert result.continue_conversation is True
    bridge.script = [{"t": "detached", "d": "On it."}]
    await _say(hass, "research", device_id=device_id)
    assert working[-1].data == {"working": True}


async def test_without_a_box_control_end_still_ends(hass: HomeAssistant, bridge, setup_entry) -> None:
    """A page or phone: end means continue_conversation off."""
    bridge.script = [{"t": "text", "d": "Bye."}, {"t": "done", "control": "end"}]
    result = await _say(hass, "that's all")
    assert result.continue_conversation is False
    bridge.script = [{"t": "text", "d": "Yes?"}, {"t": "done", "control": "listen"}]
    result = await _say(hass, "wait")
    assert result.continue_conversation is True


async def test_shared_tuning(hass: HomeAssistant, bridge, setup_entry, monkeypatch) -> None:
    clock = Clock(monkeypatch)
    traces = async_capture_events(hass, "conversation_trace")
    hass.data["conversation_tuning"] = {
        "version": 1,
        "hash": "a1b2c3d4",
        "tuning": {"conversation": {"rewake_continue_s": 10}, "answer": {"budget_s": 30}},
    }
    hass.bus.async_fire("conversation_tuning_updated", {"hash": "a1b2c3d4"})
    await _say(hass, "hi", satellite_id=SATELLITE)
    sent = bridge.turns[-1]
    assert sent["budget_s"] == 30
    assert sent["trace"]["tuning"] == "a1b2c3d4"
    assert traces[0].data["tuning"] == "a1b2c3d4"
    clock.now += 11
    await _say(hass, "again", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] != sent["thread"]

    # gone: the defaults (the option for the budget)
    del hass.data["conversation_tuning"]
    await _say(hass, "hi", satellite_id=SATELLITE)
    assert bridge.turns[-1]["budget_s"] == 15


async def test_tuning_lookup() -> None:
    from types import SimpleNamespace

    from custom_components.pi_agent import tuning

    hass = SimpleNamespace(data={"conversation_tuning": {"tuning": {"turn": {"end": {"silence_s": "1.5"}},
                                                                    "conversation": {"notice_reply_s": "x"}}}})
    assert tuning.lookup(hass, "turn.end.silence_s") == "1.5"
    assert tuning.seconds(hass, "turn.end.silence_s", 1.0) == 1.5
    assert tuning.seconds(hass, tuning.NOTICE_REPLY_S) == 300  # not a number: the default
    assert tuning.get(hass, tuning.REWAKE_CONTINUE_S) == 120
    assert tuning.tuning_hash(hass) is None
    # a flat copy of the sections works too
    hass.data["conversation_tuning"] = {"conversation.noise_retry_s": 60}
    assert tuning.seconds(hass, tuning.NOISE_RETRY_S) == 60


async def test_threads_survive_a_restart(hass: HomeAssistant, bridge, setup_entry, monkeypatch) -> None:
    clock = Clock(monkeypatch)
    await _say(hass, "hi", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]
    await hass.config_entries.async_reload(setup_entry.entry_id)
    await hass.async_block_till_done()
    clock.now += 30
    await _say(hass, "still there?", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread


async def test_person_continues_on_another_device(hass: HomeAssistant, bridge, setup_entry, monkeypatch) -> None:
    clock = Clock(monkeypatch)
    traces = async_capture_events(hass, "conversation_trace")
    await _say(hass, "[Anders] turn on the lights", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]
    # 60 s later, the same voice on another device (or the Home Assistant app): the same conversation
    clock.now += 60
    await _say(hass, "[Anders] they're still off", satellite_id="assist_satellite.kattio_box_2")
    assert bridge.turns[-1]["thread"] == thread
    # someone else on the first box straight after: their own conversation
    clock.now += 10
    await _say(hass, "[Maria] what's the weather", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] != thread
    whys = [e.data["why"] for e in traces if e.data["type"] == "voice.thread"]
    assert whys == ["new", "person", "other_person"]


async def test_unknown_voice_on_rewake_is_checked_then_decided(
    hass: HomeAssistant, bridge, setup_entry, monkeypatch
) -> None:
    clock = Clock(monkeypatch)
    await _say(hass, "[Anders] turn on the lights", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]
    # a new wake word, the voice not recognised: the conversation goes on, on trial, with a check
    clock.now += 30
    r = await _say(hass, "[unknown voice 3f2a] and the kitchen", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread
    assert bridge.turns[-1]["voice_check"] == {"expected": "Anders"}
    # the answer to "is that still you?" is recognised: it stays, no more checks
    await _say(hass, "[Anders] yes it's me", r.conversation_id, satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread
    assert "voice_check" not in bridge.turns[-1]

    # again, and this time the answer is someone else's voice: their own conversation
    clock.now += 30
    r = await _say(hass, "[unknown voice 3f2a] hello", satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread
    await _say(hass, "[Maria] no it's Maria", r.conversation_id, satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] != thread

    # still not recognised the second time: it stays (the agent heard their answer)
    clock.now += 30
    await _say(hass, "[Anders] back again", satellite_id=SATELLITE)
    thread = bridge.turns[-1]["thread"]
    clock.now += 30
    r = await _say(hass, "[unknown voice 3f2a] hi", satellite_id=SATELLITE)
    await _say(hass, "[unknown voice 3f2a] yes", r.conversation_id, satellite_id=SATELLITE)
    assert bridge.turns[-1]["thread"] == thread
