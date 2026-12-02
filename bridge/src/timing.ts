/**
 * Timing of one conversation turn, so a slow answer can be pinned on the right step: getting the session,
 * the model (time to first token, generation), tools, or the speech stream to Home Assistant.
 * All times are milliseconds since the turn started. Sent with the "done" event; the integration logs it
 * in debug mode.
 */

export interface LlmCall {
  start: number;
  /** first streamed token of any kind (thinking, text or a tool call) */
  first_token?: number;
  /** first visible text token */
  first_text?: number;
  end?: number;
  /** characters of visible text the model produced in this call */
  chars: number;
}

export interface ToolCall {
  name: string;
  start: number;
  ms?: number;
}

export class TurnTiming {
  private readonly t0 = Date.now();
  session_ready?: number;
  /** noise screening finished (screen.ts), when the turn was screened */
  screened?: number;
  first_text?: number;
  detached?: number;
  done?: number;
  readonly llm: LlmCall[] = [];
  readonly tools: ToolCall[] = [];
  /** when each piece of spoken text was sent */
  private readonly sent: number[] = [];
  private readonly openTools = new Map<string, ToolCall>();

  now(): number {
    return Date.now() - this.t0;
  }

  llmStart(): void {
    this.llm.push({ start: this.now(), chars: 0 });
  }

  llmDelta(chars: number): void {
    let call = this.llm.at(-1);
    if (!call || call.end !== undefined) {
      this.llmStart();
      call = this.llm.at(-1)!;
    }
    call.first_token ??= this.now();
    if (chars > 0) call.first_text ??= this.now();
    call.chars += chars;
  }

  llmEnd(): void {
    const call = this.llm.at(-1);
    if (call && call.end === undefined) call.end = this.now();
  }

  toolStart(id: string, name: string): void {
    const call: ToolCall = { name, start: this.now() };
    this.tools.push(call);
    this.openTools.set(id, call);
  }

  toolEnd(id: string): void {
    const call = this.openTools.get(id);
    if (call) {
      call.ms = this.now() - call.start;
      this.openTools.delete(id);
    }
  }

  /**
   * A piece of spoken text went out: while streaming, and also at the final flush (all of an answer can come
   * there, e.g. one line that is judged whole: it must still count as text, never as "no text")
   */
  textSent(chars = 1): void {
    if (chars <= 0) return;
    const t = this.now();
    this.first_text ??= t;
    this.sent.push(t);
  }

  /** Whether any text went out */
  get sentText(): boolean {
    return this.sent.length > 0;
  }

  toJSON() {
    let gap = 0;
    let gapAfter = 0;
    for (let i = 1; i < this.sent.length; i++) {
      if (this.sent[i] - this.sent[i - 1] > gap) {
        gap = this.sent[i] - this.sent[i - 1];
        gapAfter = this.sent[i - 1];
      }
    }
    return {
      session_ready: this.session_ready,
      screened: this.screened,
      first_text: this.first_text,
      text_pieces: this.sent.length,
      longest_text_gap: gap,
      longest_text_gap_at: gap ? gapAfter : undefined,
      llm: this.llm,
      tools: this.tools,
      detached: this.detached,
      done: this.done ?? this.now(),
    };
  }
}

const sec = (ms: number | undefined) => (ms === undefined ? "?" : `${(ms / 1000).toFixed(2)}s`);

/** One log line: where a turn's time went ("total 3.10s, session 0.01s, first text 1.20s, model 1: ...") */
export function timingLine(t: TurnTiming): string {
  const j = t.toJSON();
  const parts = [`total ${sec(j.done)}`];
  if (j.session_ready !== undefined && j.session_ready > 200) parts.push(`session ${sec(j.session_ready)}`);
  if (j.screened !== undefined) parts.push(`screened at ${sec(j.screened)}`);
  parts.push(j.first_text !== undefined ? `first text ${sec(j.first_text)} (${j.text_pieces} pieces)` : "no text");
  j.llm.forEach((c, i) =>
    parts.push(`model ${i + 1}: ${sec(c.start)}→${sec(c.end)}, first token +${sec(c.first_token !== undefined ? c.first_token - c.start : undefined)}, ${c.chars} chars`),
  );
  for (const tool of j.tools) parts.push(`tool ${tool.name} ${sec(tool.ms)} at ${sec(tool.start)}`);
  if (j.detached !== undefined) parts.push(`background at ${sec(j.detached)}`);
  return parts.join(", ");
}

/** Roughly how long speaking this text takes (ms), at `cps` characters a second (tuning answer.speech_cps) */
export function speechMs(text: string, cps = 14): number {
  return Math.round((text.trim().length / (cps > 0 ? cps : 14)) * 1000);
}
