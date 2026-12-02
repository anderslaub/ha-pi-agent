/**
 * Turns streamed markdown from the agent into text that sounds right when spoken by a TTS engine.
 *
 * Works incrementally: push() returns whatever can be spoken safely so far, flush() returns the rest.
 * Complete lines are always emitted. A partial line is emitted up to its last sentence end, so streaming
 * TTS can start talking before the paragraph is finished.
 *
 *  - code blocks are dropped (nobody wants code read aloud)
 *  - headings, bullets and numbered list markers are removed
 *  - table separator rows are dropped, table cells are joined with commas
 *  - **bold**, *italic*, `inline code`, ~~strike~~ markers are removed
 *  - [text](url) becomes "text", bare URLs become "a link"
 *  - emojis are removed
 *  - what a model writes that is not meant to be said: a line that is all *stage direction*, an echo of the
 *    transcript's labels ("[unknown voice 3f2a] ...", "[Anders] speaks: ..."), and a tool's name written out
 *    instead of called ("not_for_me with remark"); a leading "[Name]" label is removed
 *  - a note of the bridge's echoed at the start of a line ("[Time: 10:42]", "[System: ...]", "[Waiting for: ...]")
 *    is removed, and the rest of the line is said
 */
export class SpeechFilter {
  private buf = "";
  private inCode = false;
  /** True when the start of the current line was already emitted (line-start rules are done). */
  private lineStarted = false;
  /** Whether a code block was skipped since the last call to takeSkippedCode(). */
  private skippedCode = false;

  push(delta: string): string {
    this.buf += delta;
    this.stripNotes();
    let out = "";
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      out += this.line(line, true);
      this.lineStarted = false;
      this.stripNotes();
    }
    // Partial line: speak complete sentences early (not inside code, tables or a possible fence)
    if (!this.inCode && this.buf.length > 0) {
      const t = this.buf.trimStart();
      // (nor a line that may turn out to be a stage direction or an echoed label: it is judged whole)
      if (!t.startsWith("`") && !t.startsWith("|") && !/^(\*(?!\*)|\[)/.test(t)) {
        const m = /^[\s\S]*[^\d\s][.!?:;](?=\s)/.exec(this.buf);
        if (m && m[0].length > 0) {
          const head = m[0];
          this.buf = this.buf.slice(head.length);
          out += this.line(head, false);
          this.lineStarted = true;
        }
      }
    }
    return out;
  }

  /** An echoed note at the start of the line being built goes, once it is complete (the rest is said) */
  private stripNotes(): void {
    if (this.lineStarted || this.inCode) return;
    const m = LEADING_NOTES.exec(this.buf);
    if (m && m[0].length) this.buf = this.buf.slice(m[0].length);
  }

  flush(): string {
    const rest = this.buf;
    this.buf = "";
    const out = rest.length > 0 ? this.line(rest, false) : "";
    this.lineStarted = false;
    this.inCode = false;
    return out;
  }

  /** True once if a code block was dropped since the last call. */
  takeSkippedCode(): boolean {
    const s = this.skippedCode;
    this.skippedCode = false;
    return s;
  }

  private line(raw: string, complete: boolean): string {
    if (!this.lineStarted && /^\s*(```|~~~)/.test(raw)) {
      this.inCode = !this.inCode;
      if (this.inCode) this.skippedCode = true;
      return "";
    }
    if (this.inCode) return "";
    let s = raw;
    if (!this.lineStarted) {
      s = s.replace(LEADING_NOTES, "");
      if (!s.trim() && raw.trim()) return complete ? "\n" : "";
      if (NOT_SPOKEN.some((re) => re.test(s))) return complete ? "\n" : "";
      s = s.replace(LEADING_LABEL, "");
      // table rows
      if (/^\s*\|/.test(s)) {
        if (/^\s*\|?[\s:|-]+\|?\s*$/.test(s)) return "";
        const cells = s
          .split("|")
          .map((c) => c.trim())
          .filter((c) => c.length > 0);
        s = cells.join(", ") + ".";
      }
      s = s.replace(/^\s{0,3}#{1,6}\s+(.*)$/, (_m, h: string) => (/[.!?:]$/.test(h) ? h : `${h}.`));
      s = s.replace(/^\s*>\s?/, "");
      s = s.replace(/^\s*[-*+•]\s+/, "");
      s = s.replace(/^\s*(\d+)[.)]\s+/, "$1, ");
      if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(s)) return complete ? "\n" : ""; // horizontal rule
    }
    s = inline(s);
    return complete ? `${s}\n` : s;
  }
}

function inline(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links
    .replace(/<?https?:\/\/[^\s)>]*[^\s)>.,!?;:]>?/g, "a link")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=$|[\s.,!?;:)])/g, "$1$2") // *italic*
    .replace(/<\/?[a-zA-Z][^>]*>/g, "") // stray html tags
    .replace(EMOJI, "");
}

/**
 * Emojis (with skin tones, flags, keycaps and joined sequences) and the space before them: a TTS engine
 * either reads them out ("hamster face") or spends a whole synthesis on a moment of noise.
 */
const EMOJI =
  / ?(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{1F3FB}-\u{1F3FF}\u200D\uFE0E\uFE0F\u20E3])+/gu;

/** Whole lines that are not meant to be said (see the class doc) */
const NOT_SPOKEN = [
  /^\s*\*(?!\*)[^*\n]+\*\s*$/, // *waits a few seconds*
  /^[\s*_]*\[(?:unknown voice\b|context\b)[^\]]*\]/i,
  /^[\s*_]*(?:\[[^\]\n]{1,60}\]|"[^"\n]{1,60}")\s+speaks:/i,
  /^[\s*_`]*[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b[^\n]{0,60}$/, // not_for_me, voice_list {...}
];

/**
 * The bridge's own notes, echoed by the model at the start of a line: removed, the rest of the line is said
 * ("[Time: 10:42] Sure, ..." -> "Sure, ..."). Only complete notes (with their closing bracket).
 */
const LEADING_NOTES = /^(?:[\s*_]*\[(?:system|time|waiting for)\s*:[^\]\n]*\][*_]*[ \t]*(?:[—–-][ \t]*)?)+/i;

/** A speaker label in front of a line ("[Anders] ...", "[Anders] — ...") */
const LEADING_LABEL = /^\s*\[[^\]\n]{1,60}\]\s*(?:[—–-]\s*)?/;

/** Convenience for whole strings. */
export function toSpeech(markdown: string): string {
  const f = new SpeechFilter();
  return (f.push(markdown) + f.flush()).replace(/\n{3,}/g, "\n\n").trim();
}
