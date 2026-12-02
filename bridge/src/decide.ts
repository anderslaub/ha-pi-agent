/**
 * The decision model, behind one interface (`POST /v1/decide`): a question about what someone meant, with the
 * conversation's context (the assistant's last answer, and for `stop_meaning` what is playing), answered with a
 * probability (`{p}`), or with a probability per reading when readings are given (`{readings: [{reading, p}]}`).
 * Jev (TypeSafe) or any classifier model pi knows answers it; intent decides, never single words.
 *
 *   turn_end        has the speaker finished, so the assistant should answer now?
 *   continuation    does the text go on with the request the speaker was making (one turn, not a new one)?
 *   interruption    said while the assistant talked: do they want it to stop and listen?
 *   meant_for_me    was it said to the assistant at all?
 *   end             do they want the conversation to end?
 *   stop_meaning    said while the assistant talked ("stop", ...): readings stop_media, quiet_listen, end, nothing
 *   expects_answer  does what the assistant says by itself (a notice) ask for a reply?
 */
import type { ClassifierAnswer, ClassifierContext } from "@earendil-works/pi-ai";
import { completeContext, endContext, interruptContext } from "./screen.ts";

export const QUESTIONS = [
  "turn_end",
  "continuation",
  "interruption",
  "meant_for_me",
  "end",
  "stop_meaning",
  "expects_answer",
] as const;
export type Question = (typeof QUESTIONS)[number];

/** What "stop" (or anything said while the assistant talks) can mean */
export const STOP_READINGS = ["stop_media", "quiet_listen", "end", "nothing"] as const;
export type StopReading = (typeof STOP_READINGS)[number];

const STOP_CRITERIA: Record<StopReading, string> = {
  stop_media:
    "They want something else to stop: the music, the TV, the radio, a timer or another device (not the assistant's voice).",
  quiet_listen: "They want the assistant to stop talking and listen: they have something to say or ask.",
  end: "They want the assistant to stop and the conversation to end (they are done).",
  nothing: "It was not meant for the assistant (said to someone else, to the TV, singing along): it should carry on.",
};

/** What the voice device should do about an answer that was ducked while the decision model decided (I7) */
export type Control = "stop_speaking" | "resume_speaking" | "listen" | "end";

export const STOP_CONTROL: Record<StopReading, Control> = {
  stop_media: "stop_speaking",
  quiet_listen: "listen",
  end: "end",
  nothing: "resume_speaking",
};

export interface DecideRequest {
  question: string;
  /** the assistant's last answer (and for stop_meaning what is playing, if known) */
  context?: string;
  /** what the person said (with its voice label), or for expects_answer what the assistant says */
  text: string;
  /** the readings to weigh (any question; stop_meaning has its own) */
  readings?: string[];
  /** turn_end: how long they have been quiet */
  silence_ms?: number;
}

export interface Reading {
  reading: string;
  p: number;
}

export type DecideResult = { p: number } | { readings: Reading[] };

const flat = (s: string) => s.replace(/\s*\n\s*/g, " ");

export function isQuestion(q: unknown): q is Question {
  return typeof q === "string" && (QUESTIONS as readonly string[]).includes(q);
}

/** The request checked: an error says what is wrong */
export function parseDecide(body: unknown): DecideRequest {
  if (!body || typeof body !== "object") throw new Error("the body must be a JSON object");
  const b = body as Record<string, unknown>;
  const text = typeof b.text === "string" ? b.text.trim() : "";
  if (!text) throw new Error("text is required");
  const question = typeof b.question === "string" ? b.question.trim() : "";
  const readings = Array.isArray(b.readings)
    ? b.readings.map((r) => String(r ?? "").trim()).filter(Boolean).slice(0, 8)
    : undefined;
  if (!isQuestion(question) && !readings?.length) {
    throw new Error(`question must be one of ${QUESTIONS.join(", ")} (or give readings)`);
  }
  if (readings && readings.length === 1) throw new Error("give at least two readings");
  return {
    question,
    text,
    context: typeof b.context === "string" ? b.context : undefined,
    readings: readings?.length ? readings : undefined,
    silence_ms: Number.isFinite(Number(b.silence_ms)) ? Number(b.silence_ms) : undefined,
  };
}

/** The readings a request weighs: its own, else stop_meaning's; none for a yes/no question */
export function readingsOf(req: DecideRequest): string[] | undefined {
  if (req.readings?.length) return req.readings;
  if (req.question === "stop_meaning") return [...STOP_READINGS];
  return undefined;
}

/** The classifier's question for a request, and the name of the answer to read */
export function decisionContext(req: DecideRequest): { ctx: ClassifierContext; answer: string; keys?: string[] } {
  const said = req.context?.trim() || "";
  const readings = readingsOf(req);
  if (readings) {
    const keys = readings.map((_, i) => `r${i + 1}`);
    const criteria: Record<string, string> = {};
    readings.forEach((r, i) => {
      criteria[keys[i]] = req.question === "stop_meaning" && !req.readings ? STOP_CRITERIA[r as StopReading] : r;
    });
    const stop = req.question === "stop_meaning";
    return {
      answer: "reading",
      keys,
      ctx: {
        state: {
          situation: stop
            ? flat(`A voice assistant was talking (its reply is below) when a person in the room said something (speech-to-text,
labelled with who spoke). The assistant's voice was turned down at once. Decide what the person meant.`)
            : flat(`A voice assistant talks with a person (speech-to-text, labelled with who spoke). What they said can be read
in more than one way. Decide how probable each reading is.`),
          [stop ? "assistant_was_saying" : "assistant_said_before"]: said.slice(-600) || "(nothing yet)",
          person_said: req.text,
        },
        questions: {
          reading: { type: "choice", instructions: "Which reading is what the person meant?", criteria },
        },
      },
    };
  }
  switch (req.question as Question) {
    case "turn_end": {
      const ctx = completeContext(req.text, req.silence_ms ?? 0);
      if (said) ctx.state.assistant_said_before = said.slice(-400);
      return { ctx, answer: "complete" };
    }
    case "interruption":
      return { ctx: interruptContext(req.text, said), answer: "interrupt" };
    case "end":
      return { ctx: endContext(req.text, said), answer: "end" };
    case "continuation":
      return {
        answer: "continuation",
        ctx: {
          state: {
            situation: flat(`A voice assistant thought the person had finished their turn, but they went on talking
right away. Below is everything they said (speech-to-text, labelled with who spoke), and what the assistant said
before.`),
            assistant_said_before: said.slice(-400) || "(nothing yet)",
            person_said: req.text,
          },
          questions: {
            continuation: {
              type: "bool",
              instructions: "Is the later part a continuation of the same request or sentence?",
              criteria: {
                true: "It goes on with the same request, question or sentence (more details, the rest of it).",
                false: "It is a new request, a correction to something else, or not said to the assistant.",
              },
            },
          },
        },
      };
    case "meant_for_me":
      return {
        answer: "meant",
        ctx: {
          state: {
            situation: flat(`A voice assistant is listening in a room. Speech-to-text of what the microphone heard
(labelled with who spoke), and what the assistant said before.`),
            assistant_said_before: said.slice(-400) || "(nothing yet)",
            heard: req.text,
          },
          questions: {
            meant: {
              type: "bool",
              instructions: "Was this said to the assistant?",
              criteria: {
                true: "Someone talks to the assistant: a request, a question, an answer to it, a greeting.",
                false: "The TV, the radio, or people talking to each other.",
              },
            },
          },
        },
      };
    case "expects_answer":
      return {
        answer: "expects",
        ctx: {
          state: {
            situation: flat(`A voice assistant speaks up by itself (a reminder, a finished task, a report) in a home.
Decide whether what it says asks the listener for a reply, so it should listen afterwards.`),
            ...(said ? { conversation_before: said.slice(-400) } : {}),
            assistant_says: req.text,
          },
          questions: {
            expects: {
              type: "bool",
              instructions: "Does this ask the listener for a reply?",
              criteria: {
                true: "It asks a question or offers something that needs a yes or no ('want more?', 'shall I...?').",
                false: "It only tells something; nothing needs an answer.",
              },
            },
          },
        },
      };
    default:
      throw new Error(`unknown question ${req.question}`);
  }
}

/** The classifier's answers as the decision: p, or a p per reading (sorted, most probable first) */
export function readDecision(
  req: DecideRequest,
  plan: { answer: string; keys?: string[] },
  answers: Record<string, ClassifierAnswer>,
): DecideResult {
  const a = answers[plan.answer];
  const readings = readingsOf(req);
  if (readings && plan.keys) {
    if (a?.type !== "choice") throw new Error("the classifier gave no choice");
    const out = readings.map((reading, i) => ({ reading, p: Number(a.probabilities[plan.keys![i]] ?? 0) }));
    return { readings: out.sort((x, y) => y.p - x.p) };
  }
  if (a?.type !== "bool") throw new Error("the classifier gave no answer");
  return { p: a.probability };
}

/** The reading that is clearly ahead: at least `minP`, and `lead` ahead of the next one; undefined when none is */
export function clearlyAhead(readings: Reading[], minP = 0.5, lead = 0.2): Reading | undefined {
  const [a, b] = [...readings].sort((x, y) => y.p - x.p);
  if (!a || a.p < minP) return undefined;
  if (b && a.p - b.p < lead) return undefined;
  return a;
}

/** Without a decision model: does a notice ask for a reply? (it ends with a question) */
export function expectsAnswerFallback(text: string): boolean {
  return /\?\s*["')\]]*\s*$/.test(text.trim());
}

/** What the weigh_readings tool tells the assistant */
export function describeReadings(readings: Reading[]): string {
  const sorted = [...readings].sort((x, y) => y.p - x.p);
  const list = sorted.map((r) => `"${r.reading}": ${r.p.toFixed(2)}`).join("; ");
  const ahead = clearlyAhead(sorted);
  return ahead
    ? `Most likely: "${ahead.reading}" (${ahead.p.toFixed(2)}). All readings: ${list}. Go with the most likely one.`
    : `No reading is clearly ahead: ${list}. Ask the person which they meant, in a few words.`;
}
