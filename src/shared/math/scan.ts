/**
 * What counts as a math formula in a Markdown document.
 *
 * One rule with several readers: the server's parser (`file-io/md-math.ts`),
 * its save (`file-io/math-save.ts`) and the editor. They must agree, because a
 * formula is ORDINARY TEXT in the document, delimiters included: the save finds
 * it again in the text and writes it verbatim, and anything it does not find is
 * escaped as prose, which is what used to destroy formulas (`$\{x\}$` saved as
 * `${x}$`). Pure and dependency-free, so the parse worker and the client can
 * both bundle it.
 *
 * The rule leans towards prose. `$5 and $10`, `US$5-US$10`, `$20k-$30k` and
 * `$HOME:$PATH` hold no formula.
 */

/** A formula in a string: `from`/`to` cover the delimiters, `size` is how many `$` each has. */
export interface MathSpan {
  from: number;
  to: number;
  size: 1 | 2;
}

const DOLLAR = "$";
/** The character references that stand for a dollar: `&#36;`, `&#x24;`, `&dollar;`. */
export const DOLLAR_REFERENCE = /&(?:#0*36|#[xX]0*24|dollar);/;
/** ASCII only: Chinese and Japanese put a formula straight against a word. */
const WORD = /[A-Za-z0-9]/;
const DIGIT = /[0-9]/;

/** May a formula open after `before` (undefined or "" at the start of the text)? */
export function canOpenAfter(before: string | undefined): boolean {
  return !before || !(before === DOLLAR || before === "\\" || WORD.test(before));
}

/**
 * Is `content`, found between two runs of `size` dollars with `after` as the next
 * character, a formula? The caller has already checked `canOpenAfter`, and has
 * stopped at the FIRST unescaped run that could close.
 */
export function isInlineMath(size: number, content: string, after: string | undefined): boolean {
  if (size !== 1 && size !== 2) return false;
  if (after === DOLLAR) return false;
  if (content.trim() === "" || /\n[ \t]*\n/.test(content)) return false;
  // Backticks are code, except GitHub's `$`...`$` spelling, which is one pair at the ends.
  if (content.includes("`") && !/^`[^`]+`$/.test(content)) return false;
  // A link's middle: `[$5](a) or [$6](b)`, also as the escaper writes it.
  if (/\]\\?\(/.test(content)) return false;
  if (size === 2) return true;
  if (/^\s|\s$/.test(content)) return false;
  return !after || mayFollow(content, after);
}

/** May `after` stand straight behind a one-dollar formula holding `content`? */
function mayFollow(content: string, after: string): boolean {
  if (DIGIT.test(after) || after === "{") return false;
  // `$n$th` is a formula, `$HOME:$PATH` is not: a letter may follow only what looks like math.
  // A backslash counts before a letter alone, because the escaper adds the others itself.
  if (/[A-Za-z]/.test(after))
    return /\\[A-Za-z]|[\^{]/.test(content) || /^[A-Za-z](_\w)?$/.test(content);
  return true;
}

/** Length of the run of `$` at `i`. */
export function dollarRun(text: string, i: number): number {
  let n = i;
  while (text[n] === DOLLAR) n++;
  return n - i;
}

/**
 * The formula opening at `i` (a `$`), or null. Reads as far as the next run that
 * could close. `start` is where the text begins: nothing before it counts.
 */
export function mathAt(text: string, i: number, start = 0): MathSpan | null {
  if (text[i] !== DOLLAR || (i > start && !canOpenAfter(text[i - 1]))) return null;
  const size = dollarRun(text, i);
  if (size > 2) return null;
  for (let j = i + size; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\\") {
      j++;
      continue;
    }
    if (ch !== DOLLAR) continue;
    const run = dollarRun(text, j);
    // `\text{if $x$}` inside a `$$` formula: a single dollar does not end it.
    if (size === 2 && run === 1) continue;
    if (run !== size) return null;
    const to = j + run;
    return isInlineMath(size, text.slice(i + size, j), text[to])
      ? { from: i, to, size: size as 1 | 2 }
      : null;
  }
  return null;
}

/** Every formula in `text`, in order. */
export function scanMath(text: string): MathSpan[] {
  const spans: MathSpan[] = [];
  let i = text.indexOf(DOLLAR);
  while (i !== -1) {
    const span = mathAt(text, i);
    if (span) spans.push(span);
    i = text.indexOf(DOLLAR, span ? span.to : i + dollarRun(text, i));
  }
  return spans;
}

/**
 * The start of a line that would begin a block of its own (or finish a table's
 * or heading's) in the middle of a paragraph. There a list needs a first item
 * with words in it, and a numbered one has to start at 1.
 */
const BLOCK_START = String.raw` *(?:(?:[-+*]|0*1[.)])[ \t]+\S|#{1,6}(?:[ \t]|$)|=+[ \t]*$|[-:|][-:| \t]*$|(?:[*_][ \t]*){3,}$|>|<[A-Za-z!?/]|\x60{3}|~{3})`;
const STARTS_BLOCK = new RegExp(`^${BLOCK_START}`);
const INDENTED_BLOCK_START = new RegExp(`\n {4}(?=${BLOCK_START}| *\\$\\$(?!\\$))`, "gm");

/**
 * Four spaces in front of a line keep it in its paragraph whatever it starts
 * with, so that is how the save writes a formula's line that would start a block.
 */
export const KEEP_IN_PARAGRAPH = "    ";
export function startsBlock(line: string): boolean {
  return STARTS_BLOCK.test(line);
}

/**
 * A formula as the document holds it: without the spaces `KEEP_IN_PARAGRAPH`
 * puts in the file. The save adds them whatever the line's own indent is, so
 * that taking four off always gives the line back.
 */
export function readFormula(source: string): string {
  return source.replace(INDENTED_BLOCK_START, "\n");
}

/**
 * Which of the `escaped` dollars of `text` must stay escaped, in order: those
 * without whose backslash the scanner would read a formula (`\$x\$` is held as
 * `$x$`). A kept one ends the text before it, so what follows starts afresh.
 */
export function escapesToKeep(text: string, escaped: ReadonlySet<number>): number[] {
  const kept: number[] = [];
  let start = 0;
  for (let i = text.indexOf(DOLLAR); i !== -1; ) {
    const span = mathAt(text, i, start);
    const cut =
      span &&
      [span.from, span.from + span.size - 1, span.to - span.size, span.to - 1].find((at) =>
        escaped.has(at),
      );
    if (cut != null) {
      kept.push(cut);
      start = cut + 1;
    }
    i = text.indexOf(DOLLAR, cut != null ? start : span ? span.to : i + dollarRun(text, i));
  }
  return kept;
}

/**
 * How a `$$` block is laid out: which of its two delimiters stand on a line of
 * their own. `fence` both, `compact` neither, `open` / `close` that one only.
 */
export const MATH_SHAPES = ["fence", "compact", "open", "close"] as const;
export type MathShape = (typeof MATH_SHAPES)[number];

export function asMathShape(value: unknown): MathShape | undefined {
  return MATH_SHAPES.find((s) => s === value);
}

/** The code block attributes of a new, empty `$$` block. */
export const NEW_MATH_BLOCK = { language: "math", mathFence: "fence" satisfies MathShape };

/** Split what stands between the two `$$` into the block's text and its shape. */
export function readMathShape(raw: string): { text: string; shape: MathShape } {
  if (raw.trim() === "") return { text: "", shape: "fence" };
  const head = /^[ \t]*\n/.exec(raw)?.[0].length ?? 0;
  const tail = /\n[ \t]*$/.exec(raw)?.[0].length ?? 0;
  const shape = head ? (tail ? "fence" : "open") : tail ? "close" : "compact";
  // `$$\n$$`-like overlaps cannot reach here: the text is not blank.
  return { text: raw.slice(head, raw.length - tail), shape };
}

/** Finds the `$$` blocks of one text. Offsets are into that text. */
export interface MathBlocks {
  /** Offset of the closing `$$` of a block opening at `offset`, or null when none can open there. */
  closerOf(offset: number): number | null;
}

/**
 * Index `text` once, so that asking about every `$$` in it stays linear (#2610's rule).
 * `text` has LF line ends. Container prefixes (`> `) are left in: a closer is a
 * line's END, so they do not matter, and a quoted blank line reads as blank.
 */
export function indexMathBlocks(text: string): MathBlocks {
  /** Unescaped runs of two or more dollars by offset, each with the next one's. */
  const runs = new Map<number, { size: number; next: number }>();
  let last: { size: number; next: number } | undefined;
  for (let i = text.indexOf("$$"); i !== -1; ) {
    const n = dollarRun(text, i);
    let slashes = 0;
    while (text[i - 1 - slashes] === "\\") slashes++;
    // An escaped first dollar leaves the rest of the run standing.
    const from = slashes % 2 ? i + 1 : i;
    if (i + n - from >= 2) {
      if (last) last.next = from;
      last = { size: i + n - from, next: -1 };
      runs.set(from, last);
    }
    i = text.indexOf("$$", i + n);
  }
  const lineEnd = (from: number): number => {
    const n = text.indexOf("\n", from);
    return n === -1 ? text.length : n;
  };
  return {
    closerOf(offset) {
      const run = runs.get(offset);
      if (run?.size !== 2 || runs.get(run.next)?.size !== 2) return null;
      const close = run.next;
      if (text.slice(close + 2, lineEnd(close)).trim() !== "") return null;
      const alone = text.slice(offset + 2, Math.min(close, lineEnd(offset))).trim() === "";
      // `$$  $$` on one line is not a block.
      if (alone) return lineEnd(offset) < close ? close : null;
      return /\n[ \t\r>]*\n/.test(text.slice(offset, close)) ? null : close;
    },
  };
}

/** Does a line of `text` open a `$$` block? */
export function hasMathBlock(text: string): boolean {
  if (!text.includes("$$")) return false;
  const blocks = indexMathBlocks(text);
  for (const m of text.matchAll(/^[ \t]{0,3}(?=\$\$)/gm)) {
    if (blocks.closerOf(m.index + m[0].length) !== null) return true;
  }
  return false;
}

/** Only Markdown files have math. A document whose format is not known counts as one. */
export function formatHasMath(format: string | null | undefined): boolean {
  return !format || format === "md";
}

/**
 * The Markdown of a `$$` block, or null when these words cannot be written that
 * way and read back the same (they hold a `$$`, or a blank line in a shape that
 * allows none): the caller then writes a ```` ```math ```` fence.
 */
export function mathBlockSource(text: string, wanted: MathShape): string | null {
  for (const shape of wanted === "fence" ? [wanted] : [wanted, "fence" as const]) {
    const head = shape === "fence" || shape === "open" ? "\n" : "";
    const tail = shape === "fence" || shape === "close" ? "\n" : "";
    const raw = text === "" ? "\n" : `${head}${text}${tail}`;
    const source = `$$${raw}$$`;
    if (indexMathBlocks(source).closerOf(0) !== source.length - 2) continue;
    const back = readMathShape(raw);
    if (back.text === text && (text === "" || back.shape === shape)) return source;
  }
  return null;
}
