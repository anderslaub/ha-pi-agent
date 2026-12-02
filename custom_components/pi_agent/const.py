"""Constants for the Pi Agent integration."""

from typing import Final

DOMAIN: Final = "pi_agent"

CONF_PROMPT: Final = "prompt"
CONF_BUDGET: Final = "reply_budget"
CONF_SESSION_MODE: Final = "session_mode"
CONF_RESET_HOURS: Final = "reset_hours"
CONF_ANNOUNCE: Final = "announce"
CONF_DETACH_MESSAGE: Final = "detach_message"
CONF_BUSY_MESSAGE: Final = "busy_message"
CONF_FAILED_MESSAGE: Final = "failed_message"
CONF_WORKSPACE: Final = "workspace"
CONF_DEBUG: Final = "debug"
CONF_NOISE_FILTER: Final = "noise_filter"
# No longer used: voice devices always listen again after an answer (multi-turn); an old entry may still have it
CONF_CONVERSATION: Final = "conversation"
CONF_MEDIA_PLAYERS: Final = "media_players"

SESSION_PER_CONVERSATION: Final = "per_conversation"
SESSION_PER_DEVICE: Final = "per_device"

# Announce what the assistant says by itself: "auto" = unless an integration that delivers notices is loaded
# (older entries have true, which counts as auto, or false = off)
ANNOUNCE_AUTO: Final = "auto"
ANNOUNCE_ON: Final = "on"
ANNOUNCE_OFF: Final = "off"
# Integrations that deliver the pi_agent_notice events themselves (speak them, show them, send them to a phone)
NOTICE_DELIVERY_DOMAINS: Final = ("kattio",)

DEFAULT_OPTIONS: Final = {
    CONF_PROMPT: "",
    CONF_BUDGET: 15,
    CONF_SESSION_MODE: SESSION_PER_CONVERSATION,
    CONF_RESET_HOURS: 4,
    CONF_ANNOUNCE: ANNOUNCE_AUTO,
    CONF_DETACH_MESSAGE: "I'm on it. I'll let you know when it's done.",
    CONF_BUSY_MESSAGE: "I'm still working on the last thing. I'll get to that right after.",
    CONF_FAILED_MESSAGE: "Sorry, I couldn't finish that task.",
    CONF_WORKSPACE: "",
    CONF_DEBUG: False,
    CONF_NOISE_FILTER: True,
    # empty: every media player (except the voice device's own)
    CONF_MEDIA_PLAYERS: [],
}

EVENT_TASK_STARTED: Final = "pi_agent_task_started"
EVENT_TASK_FINISHED: Final = "pi_agent_task_finished"
EVENT_WAKEUP: Final = "pi_agent_wakeup"
# Everything the assistant says by itself (finished tasks, wake-ups, hamsters, prompts run by automations, messages passed on), in
# one form, for an integration or automation that delivers it (see README: Notices)
EVENT_NOTICE: Final = "pi_agent_notice"
# A hamster's run (hamsters.py): started and done, correlated by job_id; every step in between with debug on
EVENT_HAMSTER_STARTED: Final = "pi_agent_hamster_started"
EVENT_HAMSTER_STEP: Final = "pi_agent_hamster_step"
EVENT_HAMSTER_DONE: Final = "pi_agent_hamster_done"

# assist_satellite's AssistSatelliteEntityFeature.START_CONVERSATION (importing it would load the TTS stack early)
SATELLITE_START_CONVERSATION: Final = 2

# While a background task runs, ask the bridge this often (default of the tuning key answer.task_check_s) whether it is still going (a lost task must not
# leave a voice satellite showing "working" for good)
TASK_CHECK_SECONDS = 180
# How often to ask the bridge whether the assistant is ready (model loaded, warm-up done), for the "loading"
# face on voice satellites. While loading, the satellites get a refresh every time.
READY_CHECK_SECONDS = 10
# Noise filter: after a remark about background noise, the next text in that conversation within this time is the
# answer to it (noise again ends the conversation quietly). Default of the tuning key conversation.noise_retry_s
NOISE_RETRY_SECONDS = 120
