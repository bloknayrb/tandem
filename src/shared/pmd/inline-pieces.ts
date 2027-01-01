/**
 * The pieces of a PMD inline source (SPEC 3.3), in the order they are written,
 * with what opens and what closes paired up: CommonMark 0.31.2's inlines and the
 * inline directives in one pass, as the page engine reads them (pmd-rs,
 * `inline.rs`). `inlines.ts` makes nodes of them; the editor's view of a raw run
 * and the form reader use them as they are, so nobody reads brackets a second
 * way.
 *
 * Linear, and flat: nothing here calls itself, however deep the brackets nest.
 */
import { type AttrBlock, AttrScan } from "./attrs.js";
import { ASCII_PUNCT, matchEntity } from "./entities.js";
import { matchAutolink, matchInlineHtml } from "./html.js";
import { CodeRuns, codeSpanValue, matchTarget, runEnd } from "./inline-spans.js";
import { charFrom, charUpTo, isLetterOrDigit, isPunctuation, isUnicodeSpace } from "./letters.js";
import { matchLabel, normalizeLabel, type RefMap } from "./refs.js";
import { isSpaceOrTab, trimEndBy } from "./space.js";

/** Where a link or an image goes, and the name of the definition it is from, if any. */
export interface Goal {
  url: string;
  title: string | null;
  ref: string | null;
}

/** What a closing bracket ends. */
export type Closed =
  | { type: "link"; goal: Goal }
  | { type: "image"; goal: Goal }
  | { type: "directive"; name: string; attrs: AttrBlock | null };

interface At {
  /** Span in the source, `[at, end)`. */
  at: number;
  end: number;
}

export type Piece = At &
  (
    | { kind: "text" | "code"; value: string }
    | { kind: "html" }
    | { kind: "break"; hard: boolean }
    /** A directive with no brackets. */
    | { kind: "directive"; name: string; attrs: AttrBlock }
    /** A run of `*`, `_` or `~`. */
    | { kind: "run"; run: Run }
    /** A bracket and what belongs to it, `![` or `:name[`: text if nothing closes it. */
    | { kind: "open" }
    /** Where the thing starts that a later `end` ends: the last one started. */
    | { kind: "start"; image: boolean }
    | { kind: "end"; closed: Closed }
  );

export interface Run {
  ch: "*" | "_" | "~";
  length: number;
  canOpen: boolean;
  canClose: boolean;
  /** How many of its marks have not paired up. */
  left: number;
  /** How many marks each pair that ends at it takes, the innermost first. */
  ends: number[];
  /** The same for the pairs that start at it, the innermost first. */
  starts: number[];
}

type Opener = { type: "link" } | { type: "image" } | { type: "directive"; name: string };

interface Bracket {
  opener: Opener;
  /** Index of its piece. */
  piece: number;
  /** Where the text after it starts. */
  from: number;
  /** Was a bracket opened after it? */
  holds: boolean;
  /** How many runs were waiting when it was opened. */
  waiting: number;
}

/** A directive's name inline, where no letter, digit or colon is before its colon. */
const NAME = /[a-z][a-z0-9-]*/y;
/** One character, and the ones after it that mean nothing of their own. */
const PLAIN = /[^][^\\\n`*_~[\]!:<&]*/y;

/** Whether a run can open and can close (SPEC 3.3, Emphasis, Struck text). */
function flanking(ch: string, before: string, after: string): [open: boolean, close: boolean] {
  // The start and the end of the text count as whitespace. U+0000 reads as
  // U+FFFD (CommonMark 2.3), a symbol, after the inline read.
  const space = (c: string) => c === "" || isUnicodeSpace(c);
  const punct = (c: string) => c === "\0" || isPunctuation(c);
  const left = !space(after) && (!punct(after) || space(before) || punct(before));
  const right = !space(before) && (!punct(before) || space(after) || punct(after));
  if (ch !== "_") return [left, right];
  return [left && (!right || punct(before)), right && (!left || punct(after))];
}

/** Can `opener` and `closer`, runs of one character, pair up? */
function pairs(opener: Run, closer: Run): boolean {
  // Struck text has no rule of three: a run pairs with one as long as itself.
  if (closer.ch === "~") return opener.left === closer.left;
  const both = opener.canClose || closer.canOpen;
  return !(both && (opener.length + closer.length) % 3 === 0 && closer.length % 3 !== 0);
}

class Reader {
  readonly pieces: Piece[] = [];
  /** For each `[` that a `]` answers, where that is, whether or not the two make anything. */
  readonly closes = new Map<number, number>();
  private text = "";
  /** Where `text` starts. */
  private textAt = 0;
  private pos = 0;
  private waiting: Run[] = [];
  private brackets: Bracket[] = [];
  /**
   * A link holds no link: once one has come, the brackets of links open around
   * it close nothing. They are the lowest ones, this many.
   */
  private around = 0;
  private readonly attrs: AttrScan;
  private readonly codeRuns: CodeRuns;
  private readonly noHtml = new Set<string>();

  constructor(
    private readonly s: string,
    private readonly refs: RefMap,
  ) {
    this.attrs = new AttrScan(s);
    this.codeRuns = new CodeRuns(s);
  }

  read(): void {
    while (this.pos < this.s.length) this.one();
    this.flush();
    this.pairUp(0);
  }

  private one(): void {
    const c = this.s[this.pos];
    if (c === "\\") return this.backslash();
    if (c === "\n") return this.lineEnd(this.s.endsWith("  ", this.pos));
    if (c === "`") return this.code();
    if (c === "*" || c === "_" || c === "~") return this.run(c);
    if (c === "!" && this.s[this.pos + 1] === "[") return this.open({ type: "image" }, 2);
    if (c === "[") return this.open({ type: "link" }, 1);
    if (c === "]") return this.close();
    if (this.mayStart(c)) return;
    PLAIN.lastIndex = this.pos;
    PLAIN.test(this.s);
    this.add(PLAIN.lastIndex);
  }

  /** What starts with `c` only if all of it is there; else `c` is text. */
  private mayStart(c: string): boolean {
    if (c === ":") return this.directive();
    if (c === "<") return this.angle();
    return c === "&" && this.entity();
  }

  /** Add the source up to `end` to the text, or `value` in its place. */
  private add(end: number, value = this.s.slice(this.pos, end)): void {
    if (this.text === "") this.textAt = this.pos;
    this.text += value;
    this.pos = end;
  }

  private flush(): void {
    if (this.text === "") return;
    this.pieces.push({ kind: "text", at: this.textAt, end: this.pos, value: this.text });
    this.text = "";
  }

  /** Push the piece that the source up to `piece.end` makes. */
  private push(piece: Piece): void {
    this.flush();
    this.pieces.push(piece);
    this.pos = piece.end;
  }

  private backslash(): void {
    const next = this.s[this.pos + 1] ?? "";
    // What is before the backslash is text, spaces too.
    if (next === "\n") return this.breakAt(this.pos + 2, true);
    if (ASCII_PUNCT.test(next)) return this.add(this.pos + 2, next);
    this.add(this.pos + 1);
  }

  /** A line end: hard after two spaces or more. The blanks before it are not text. */
  private lineEnd(hard: boolean): void {
    this.text = trimEndBy(this.text, isSpaceOrTab);
    this.breakAt(this.pos + 1, hard);
  }

  private breakAt(from: number, hard: boolean): void {
    this.push({ kind: "break", at: this.pos, end: runEnd(this.s, from, " "), hard });
  }

  private code(): void {
    const { s, pos: at } = this;
    const from = runEnd(s, at, "`");
    const close = this.codeRuns.close(from, from - at);
    if (close === -1) return this.add(from);
    const value = codeSpanValue(s.slice(from, close));
    this.push({ kind: "code", at, end: close + from - at, value });
  }

  private run(ch: Run["ch"]): void {
    const at = this.pos;
    const end = runEnd(this.s, at, ch);
    const length = end - at;
    const [canOpen, canClose] = flanking(ch, charUpTo(this.s, at), charFrom(this.s, end));
    // One tilde or two strike text, and a longer run is text.
    if ((ch === "~" && length > 2) || !(canOpen || canClose)) return this.add(end);
    const run: Run = { ch, length, canOpen, canClose, left: length, ends: [], starts: [] };
    this.waiting.push(run);
    this.push({ kind: "run", at, end, run });
  }

  /** A character written by name or number: text that opens and closes nothing. */
  private entity(): boolean {
    const ent = matchEntity(this.s, this.pos);
    if (!ent) return false;
    // A space written so is not one that the end of a line drops: it is kept
    // apart from the text before it.
    if (isSpaceOrTab(ent.value.at(-1) ?? "")) {
      this.push({ kind: "text", at: this.pos, end: ent.end, value: ent.value });
    } else this.add(ent.end, ent.value);
    return true;
  }

  /** An address between `<` and `>`, or HTML. */
  private angle(): boolean {
    const { s, pos: at } = this;
    const auto = matchAutolink(s, at);
    if (auto) {
      this.around = this.brackets.length;
      const end = auto.end - 1;
      this.push({ kind: "start", at, end: at + 1, image: false });
      this.push({ kind: "text", at: at + 1, end, value: auto.text });
      const goal = { url: auto.url, title: null, ref: null };
      this.push({ kind: "end", at: end, end: auto.end, closed: { type: "link", goal } });
      return true;
    }
    const end = matchInlineHtml(s, at, this.noHtml);
    if (end !== -1) this.push({ kind: "html", at, end });
    return end !== -1;
  }

  private open(opener: Opener, length: number): void {
    const last = this.brackets.at(-1);
    if (last) last.holds = true;
    this.push({ kind: "open", at: this.pos, end: this.pos + length });
    const piece = this.pieces.length - 1;
    const waiting = this.waiting.length;
    this.brackets.push({ opener, piece, from: this.pos, holds: false, waiting });
  }

  /** `:name{attrs}`, or the start of `:name[content]{attrs}`. */
  private directive(): boolean {
    const { s, pos: at } = this;
    const before = charUpTo(s, at);
    if (before === ":" || isLetterOrDigit(before)) return false;
    NAME.lastIndex = at + 1;
    const name = NAME.exec(s)?.[0];
    if (name === undefined) return false;
    const after = at + 1 + name.length;
    if (s[after] === "[") {
      this.open({ type: "directive", name }, name.length + 2);
      return true;
    }
    const attrs = this.attrs.at(after);
    if (attrs) this.push({ kind: "directive", at, end: attrs.end, name, attrs });
    return attrs !== null;
  }

  private close(): void {
    const at = this.pos;
    const bracket = this.brackets.pop();
    if (!bracket) return this.add(at + 1);
    this.closes.set(bracket.from - 1, at);
    const active = this.brackets.length >= this.around;
    this.around = Math.min(this.around, this.brackets.length);
    const closed = bracket.opener.type === "link" && !active ? null : this.closedBy(bracket);
    // Not closed, what it held is now in the bracket around it.
    if (!closed) return this.add(at + 1);
    if (closed.type === "link") this.around = this.brackets.length;
    this.flush();
    this.pairUp(bracket.waiting);
    const open = this.pieces[bracket.piece];
    this.pieces[bracket.piece] = {
      kind: "start",
      at: open.at,
      end: open.end,
      image: closed.type === "image",
    };
    this.push({ kind: "end", at, end: closed.end, closed });
  }

  /** What the `]` at `pos` makes of `bracket`, and where that ends; null for text. */
  private closedBy({ opener, from, holds }: Bracket): (Closed & { end: number }) | null {
    const after = this.pos + 1;
    if (opener.type === "directive") {
      const attrs = this.attrs.at(after);
      return { ...opener, attrs, end: attrs?.end ?? after };
    }
    // A target in parentheses comes first, then a name (SPEC 3.3).
    const target = matchTarget(this.s, after);
    if (target) {
      const { url, title, end } = target;
      return { ...opener, goal: { url, title, ref: null }, end };
    }
    const named = this.named(from, holds);
    return named && { ...opener, ...named };
  }

  /**
   * The definition that the brackets ending at `pos` name: by the name in
   * brackets straight after them, else, with `[]` or nothing there, by their own
   * text, which starts at `from` and can hold no bracket.
   */
  private named(from: number, holds: boolean): { goal: Goal; end: number } | null {
    if (this.refs.size === 0) return null;
    const { s, pos } = this;
    const labelEnd = matchLabel(s, pos + 1);
    if (labelEnd === -1 && holds) return null;
    const name = labelEnd === -1 ? s.slice(from, pos) : s.slice(pos + 2, labelEnd - 1);
    const ref = normalizeLabel(name);
    const def = this.refs.get(ref);
    if (!def) return null;
    const own = s.startsWith("[]", pos + 1) ? pos + 3 : pos + 1;
    return {
      goal: { url: def.url, title: def.title, ref },
      end: labelEnd === -1 ? own : labelEnd,
    };
  }

  /**
   * Pair up the runs that wait, from the one at `from` on: CommonMark's
   * delimiter algorithm. For each kind of closer, `floors` has how many of the
   * openers, from the first, are known not to match it.
   */
  private pairUp(from: number): void {
    const openers: Run[] = [];
    const floors = new Map<string, number>();
    for (const run of this.waiting.splice(from)) {
      while (run.canClose && run.left > 0) {
        const kind = `${run.ch}${run.canOpen}${run.length % 3}`;
        const floor = floors.get(kind) ?? 0;
        let k = openers.length - 1;
        while (k >= floor && !(openers[k].ch === run.ch && pairs(openers[k], run))) k--;
        if (k < floor) {
          floors.set(kind, openers.length);
          break;
        }
        const opener = openers[k];
        const marks = run.ch === "~" ? run.left : Math.min(run.left, opener.left, 2);
        opener.starts.push(marks);
        run.ends.push(marks);
        opener.left -= marks;
        run.left -= marks;
        // What is between the two opens nothing any more.
        openers.length = k + (opener.left > 0 ? 1 : 0);
        for (const [key, f] of floors) if (f > openers.length) floors.set(key, openers.length);
      }
      if (run.canOpen && run.left > 0) openers.push(run);
    }
  }
}

export interface InlinePieces {
  pieces: Piece[];
  /** For each `[` that a `]` answers, where that is, whether or not the two make anything. */
  closes: ReadonlyMap<number, number>;
}

/** Read `s`, with the definitions of the body it is in. */
export function readPieces(s: string, refs: RefMap): InlinePieces {
  const reader = new Reader(s, refs);
  reader.read();
  return reader;
}
