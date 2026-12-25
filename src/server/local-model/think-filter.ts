/**
 * Hide a model's inline reasoning from the chat (#1123 part C, Decision D-C2,
 * Ruling C-6). A "thinking" model can put its reasoning in `content` as
 * `<think>…</think>`; chat shows only the answer. Only what is SHOWN changes:
 * the loop still echoes each turn's raw content back to the model (R2.8).
 *
 * A streaming filter, one per turn (the sink calls `finish` at each turn's
 * end, which resets it):
 *  - a closed block is never shown, wherever it is (R2.1);
 *  - an unclosed `<think>` that opens the turn — after leading whitespace and
 *    leading closed blocks (and format characters such as U+200B) — hides
 *    the rest of the turn (R2.2);
 *  - a `<think>` later in the text is HELD until it closes (then dropped) or
 *    the turn ends; it is released as text only when `finish(true)` is called,
 *    which the sink does only at a `clean` end; otherwise it is dropped (R2.3);
 *  - blocks do not nest: the first `</think>` after an opening tag closes it;
 *  - the tags are exactly `<think>` and `</think>`, ASCII case-insensitive, no
 *    attributes; `<think foo>`, `<thinking>` and `<reasoning>` are text
 *    (R2.5). A tag split across deltas is matched;
 *  - a lone `</think>`, in a turn that has shown no think tag of its own, ends
 *    reasoning whose opening tag the server's chat template consumed (#2471):
 *    everything before it is dropped. Only where it reads as a tag, not as a
 *    quote of one ({@link LoneCloseContext}); anywhere else it is text. The
 *    filter has already returned the reasoning by then, so it reports a
 *    {@link ThinkCut} and the caller drops what it kept.
 *
 * Cost (R2.6): each input character is examined at most twice — once as it
 * arrives and, when it ends a candidate tag that turns out not to be one, once
 * more as the possible start of the next (a tag holds `<` only at index 0, so
 * no other character can start one). Memory is the held text (capped at
 * the sink's cap plus one tag) plus a tail of at most seven characters; a block that
 * opens the turn is dropped as it streams.
 *
 * Whitespace and format characters before the first visible character pass
 * straight through: the sink never mints a row for a buffer that is only these
 * (`isShownTextEmpty`), so they are invisible, and text with no `<think>`
 * reaches the sink exactly as it arrived.
 *
 * Leading is judged per code point (#1123 part B, R0.3): a format character
 * outside the BMP (U+E0001…) arrives as two UTF-16 code units, neither of
 * which is `\p{Cf}` alone, so a high surrogate in the lead is judged with the
 * code unit after it.
 */

const OPEN = "<think>";
const CLOSE = "</think>";

/** A lone closing tag ended leaked reasoning during the last `push`. */
export interface ThinkCut {
  /** How much of the string that `push` returned came before the tag. */
  at: number;
  /** The tag as written, for a caller that has to put the text back. */
  tag: string;
}

const OPENING_MARKS = "([{<|\\\u201C\u2018\u201E\u00AB\u2039\u300C\u300E";
const SYMMETRIC_MARKS = "\"'*_";
/** Whitespace that keeps a tag on the same line as the words before it. */
const isInlineSpace = (c: string) => c !== "\n" && /\s/.test(c);

/**
 * Would a `</think>` here be the model's own tag, or an answer quoting one?
 * A template leak puts the tag at the start of a line or straight after the
 * last word of the reasoning. A quote puts a space, a backtick, a quote mark
 * or a bracket before it, or stands in code. In doubt it is a quote, so the
 * text stays. O(1) state, fed every shown character.
 */
class LoneCloseContext {
  /** The marker of the open code fence, or "". */
  private fence = "";
  /** Still in the line's indentation or its leading fence marker. */
  private lineStart = true;
  private marker = "";
  private markerRun = 0;
  /** Backticks just seen, and how many opened the inline code we are in (0: none). */
  private ticks = 0;
  private codeTicks = 0;
  /** The last character that is not a symmetric mark, and whether marks follow it. */
  private lastSolid = "\n";
  private marked = false;

  see(c: string): void {
    if (c === "\n") {
      this.settleTicks();
      // A fence that starts after a list marker or `>`, left open by its line.
      if (this.fence === "" && this.markerRun === 0 && this.codeTicks >= 3) this.fence = "`";
      this.lineStart = true;
      this.marker = "";
      this.markerRun = 0;
      this.codeTicks = 0;
      this.lastSolid = c;
      this.marked = false;
      return;
    }
    if (this.lineStart) this.seeLineStart(c);
    if (c === "`") this.ticks += 1;
    else this.settleTicks();
    if (SYMMETRIC_MARKS.includes(c)) {
      this.marked = true;
    } else {
      this.lastSolid = c;
      this.marked = false;
    }
  }

  /** A run of backticks ended: it opens inline code, or closes one its length opened. */
  private settleTicks(): void {
    if (this.ticks === 0) return;
    if (this.codeTicks === 0) this.codeTicks = this.ticks;
    else if (this.codeTicks === this.ticks) this.codeTicks = 0;
    this.ticks = 0;
  }

  private seeLineStart(c: string): void {
    if ((c === "`" || c === "~") && (this.markerRun === 0 || c === this.marker)) {
      this.marker = c;
      this.markerRun += 1;
      if (this.markerRun !== 3) return;
      if (this.fence === "") this.fence = c;
      else if (this.fence === c) this.fence = "";
    } else if (this.markerRun > 0 || !isInlineSpace(c)) {
      this.lineStart = false;
    }
  }

  isOwnTag(): boolean {
    this.settleTicks();
    if (this.fence !== "" || this.codeTicks > 0) return false;
    if (isInlineSpace(this.lastSolid) || OPENING_MARKS.includes(this.lastSolid)) return false;
    // A quote or emphasis mark at the start of a line opens; after a word it closes.
    return !(this.marked && this.lastSolid === "\n");
  }
}

type Mode =
  /** Nothing visible yet this turn: only whitespace and closed blocks. */
  | "lead"
  /** Visible text has been shown. */
  | "shown"
  /** Inside a block that opened the turn: dropped. */
  | "hiding"
  /** Inside a block that opened after visible text: held. */
  | "holding";

let scannedForTests = 0;
let maxBufferedForTests = 0;

/** Characters examined by every filter since the last reset (test seam, R2.6). */
export function thinkFilterScannedForTests(): number {
  return scannedForTests;
}
export function resetThinkFilterScannedForTests(): void {
  scannedForTests = 0;
  maxBufferedForTests = 0;
}
/**
 * The most text any filter has held at once since the last reset (held block
 * plus tail): pins, through the shipped sink, that the filter it builds is
 * bounded by the sink's cap plus one tag (#1123 part B, R0.2).
 */
export function thinkFilterMaxBufferedForTests(): number {
  return maxBufferedForTests;
}

/**
 * Whitespace and Unicode format characters (`\p{Cf}`: zero-width space and
 * joiners, bidi marks, word joiner, soft hyphen, BOM, tag characters) show
 * nothing. Text that is only these is not shown text: the sink mints no row
 * for it, and the harness does not count it as text the user saw (#1123 part
 * B, R0.1). `trim()` alone keeps U+200B, U+200C, U+200D, U+200E, U+200F,
 * U+2060, U+202E and U+00AD. Judged per code point.
 */
export function isShownTextEmpty(text: string): boolean {
  return /^[\s\p{Cf}]*$/u.test(text);
}

/**
 * Leading for the "opens the turn" rule: whitespace, and Unicode format
 * characters (zero-width space, BOM, bidi marks — `\p{Cf}`), which show
 * nothing either. Both still pass through; the sink never mints a row for a
 * buffer that is only these, because its emptiness check is
 * `isShownTextEmpty`, not `trim()`. `c` is one code point.
 */
const isLeading = (c: string) => isShownTextEmpty(c);

const isHighSurrogate = (c: string) => c >= "\uD800" && c <= "\uDBFF";
const isLowSurrogate = (c: string) => c >= "\uDC00" && c <= "\uDFFF";

/** ASCII-only case folding: `<THINK>` is a tag, the Kelvin sign is not a "k". */
const asciiLower = (s: string) =>
  s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

export class ThinkFilter {
  private mode: Mode = "lead";
  /** A candidate tag: a prefix of the tag this mode is looking for. */
  private tail = "";
  /** The held block, its opening tag as written included. */
  private held = "";
  private heldOverflow = false;
  /** A high surrogate seen in the lead, waiting for its low half to be judged
   *  as one code point (R0.3). It has already been passed through. */
  private leadHigh = "";
  /**
   * Held text beyond this is never shown: on release it goes through the
   * sink's cap, which keeps at most that many characters plus a marker. One
   * tag above it, so a held block is never cut below what the cap keeps.
   */
  private readonly heldCap: number;
  private context = new LoneCloseContext();
  /** No think tag has acted this turn, so a lone closing one still may (#2471). */
  private mayCut = true;
  /** The cut was made. A further lone tag before any answer is the same leak
   *  repeated, not text: kept, it would pass for the answer. */
  private hasCut = false;
  private cutTag: string | null = null;
  private cut: ThinkCut | null = null;

  /**
   * `showCap`: the most text the caller will ever show (the sink's cap).
   * Required, so no caller builds an unbounded filter by omission (R0.2);
   * pass `Number.POSITIVE_INFINITY` to mean "no cap" on purpose.
   */
  constructor(showCap: number) {
    this.heldCap = showCap + OPEN.length;
  }

  /** Characters this filter is keeping right now (held block + tail): the
   *  memory bound of R2.6, for tests. */
  bufferedForTests(): number {
    return this.held.length + this.tail.length;
  }

  /**
   * Feed one delta; returns the text that may be shown now. Ask
   * {@link takeCut} straight after: it says whether leaked reasoning ended in
   * this delta, and where.
   */
  push(delta: string): string {
    let out = "";
    for (let i = 0; i < delta.length; i++) {
      out += this.step(delta[i]);
      if (this.cutTag !== null) {
        this.cut = { at: out.length, tag: this.cutTag };
        this.cutTag = null;
      }
    }
    return out;
  }

  /** The cut the last `push` found, once. At most one per turn. */
  takeCut(): ThinkCut | null {
    const cut = this.cut;
    this.cut = null;
    return cut;
  }

  /**
   * Characters of plain text the filter is holding only because they might
   * start a tag (`<`, `<th`…), outside any block. The sink counts them toward
   * its cap and its flush trigger, so text with no `<think>` trips both at
   * exactly the character master did (R2.4).
   */
  pendingLiteral(): number {
    return this.mode === "lead" || this.mode === "shown" ? this.tail.length : 0;
  }

  /** Give up the pending candidate as plain text (the cap tripped: nothing
   *  after it is shown anyway). */
  takePendingLiteral(): string {
    if (this.pendingLiteral() === 0) return "";
    const t = this.tail;
    this.tail = "";
    return t;
  }

  /**
   * End the turn and reset. Returns what is still owed to the display: a
   * pending candidate tag that never completed (it is plain text), and — only
   * with `release` — a held block, as written.
   */
  finish(release: boolean): string {
    let out = "";
    if (this.mode === "lead" || this.mode === "shown") out = this.tail;
    else if (this.mode === "holding" && release) out = this.held + this.tail;
    this.mode = "lead";
    this.tail = "";
    this.held = "";
    this.heldOverflow = false;
    this.leadHigh = "";
    this.context = new LoneCloseContext();
    this.mayCut = true;
    this.hasCut = false;
    this.cut = null;
    return out;
  }

  /** Could `candidate` still become a tag this mode acts on? The whole tag
   *  counts, and is told apart by its length. */
  private matches(candidate: string): string | undefined {
    const lower = asciiLower(candidate);
    const inBlock = this.mode === "hiding" || this.mode === "holding";
    if (!inBlock && OPEN.startsWith(lower)) return OPEN;
    const actsOnClose = inBlock || this.mayCut || this.repeatsCut();
    return actsOnClose && CLOSE.startsWith(lower) ? CLOSE : undefined;
  }

  private repeatsCut(): boolean {
    return this.hasCut && this.mode === "lead";
  }

  private step(c: string): string {
    scannedForTests += 1;
    // A high surrogate in the lead is judged with the unit after it; anything
    // but its low half makes it a lone surrogate, which is not leading.
    if (this.leadHigh !== "" && !isLowSurrogate(c)) {
      this.leadHigh = "";
      if (this.mode === "lead") this.mode = "shown";
    }
    if (this.tail.length === 0 && c !== "<") return this.literal(c);
    const candidate = this.tail + c;
    const target = this.matches(candidate);
    if (target !== undefined) {
      if (candidate.length < target.length) {
        this.tail = candidate;
        return "";
      }
      this.tail = "";
      if (target === CLOSE && (this.mode === "lead" || this.mode === "shown")) {
        return this.loneClose(candidate);
      }
      this.mayCut = false;
      this.tag(candidate);
      return "";
    }
    // Not a tag: everything before `c` is plain text, and `c` may start the
    // next candidate (only a `<` can).
    let out = "";
    for (const ch of this.tail) out += this.literal(ch);
    this.tail = "";
    return out + this.step(c);
  }

  /** A `</think>` with no block open: the end of leaked reasoning, or text. */
  private loneClose(written: string): string {
    if (this.repeatsCut()) return "";
    if (this.context.isOwnTag()) {
      this.mayCut = false;
      this.hasCut = true;
      this.cutTag = written;
      // The answer starts here, so a block opening it is hidden like any lead.
      this.mode = "lead";
      return "";
    }
    let out = "";
    for (const ch of written) out += this.literal(ch);
    return out;
  }

  private literal(c: string): string {
    if (this.mode === "lead" || this.mode === "shown") this.context.see(c);
    switch (this.mode) {
      case "lead":
        if (this.leadHigh !== "") {
          // `c` is the low half (checked in `step`): judge the pair.
          const pair = this.leadHigh + c;
          this.leadHigh = "";
          if (!isLeading(pair)) this.mode = "shown";
        } else if (isHighSurrogate(c)) {
          this.leadHigh = c;
        } else if (!isLeading(c)) {
          this.mode = "shown";
        }
        return c;
      case "shown":
        return c;
      case "hiding":
        return "";
      case "holding":
        this.hold(c);
        return "";
    }
  }

  private hold(text: string): void {
    if (this.heldOverflow) return;
    this.held += text;
    if (this.held.length > this.heldCap) {
      this.held = this.held.slice(0, this.heldCap);
      this.heldOverflow = true;
    }
    const buffered = this.held.length + this.tail.length;
    if (buffered > maxBufferedForTests) maxBufferedForTests = buffered;
  }

  private tag(written: string): void {
    switch (this.mode) {
      case "lead":
        this.mode = "hiding";
        return;
      case "shown":
        this.mode = "holding";
        this.held = "";
        this.heldOverflow = false;
        this.hold(written);
        return;
      case "hiding":
        // Closed a block that opened the turn: still at the turn's start, so
        // a block opening next is hidden too.
        this.mode = "lead";
        return;
      case "holding":
        // Closed a later block: drop it.
        this.held = "";
        this.heldOverflow = false;
        this.mode = "shown";
        return;
    }
  }
}

/**
 * What a whole turn's text shows: `release` as the sink would pass it (true
 * only for the text of a `clean` end). For the measurement harness, which
 * judges shown text (R5.2).
 */
export function shownText(raw: string, release: boolean): string {
  const f = new ThinkFilter(Number.POSITIVE_INFINITY);
  const pushed = f.push(raw);
  const cut = f.takeCut();
  const text = pushed + f.finish(release);
  if (cut === null) return text;
  return withoutLeak(leakedBefore(text.slice(0, cut.at), cut), text.slice(cut.at));
}

/** What a cut dropped, kept in case nothing follows; null when nothing in it
 *  was visible, so dropping it loses nothing. */
export function leakedBefore(before: string, cut: ThinkCut): string | null {
  return isShownTextEmpty(before) ? null : before + cut.tag;
}

/** The turn's text after a cut. Never empties a reply: when nothing visible
 *  followed the tag, the text goes back as it was written. */
export function withoutLeak(leaked: string | null, after: string): string {
  return leaked !== null && isShownTextEmpty(after) ? leaked + after : after;
}
