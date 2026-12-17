/**
 * A lower bound on a document's Yjs state, read from its raw text before it is
 * parsed (#1982).
 *
 * Populating a document of very many tiny blocks is slow and memory-hungry
 * (one `Y.XmlElement` per block), so waiting for the populate to finish before
 * measuring the state would let exactly the shapes the state check exists for
 * run first. This counts blocks from the text and refuses early when even the
 * cheapest possible block would put the state over `MAX_DOCUMENT_STATE_BYTES`.
 *
 * **Every count here is a lower bound, never an estimate.** A line is counted
 * only when it certainly starts a new `Y.XmlElement`; anything ambiguous (an
 * indented line, the inside of a fence, front matter or an HTML block, a
 * lazy continuation) counts zero. A miscount upward would refuse a document
 * that fits, so where the grammar is unclear the scan undercounts and the
 * post-populate measurement (`sync-state-cap.ts`) remains the real check.
 *
 * `MIN_STATE_BYTES_PER_BLOCK` is half the smallest state per block measured
 * through the real adapters for #1982 (yjs 13.6.33): an `.md` thematic break,
 * a bare `horizontalRule` element, at 23.9 bytes. Every other shape measured
 * higher — `.txt` empty lines 27, `.md` fences 29, paragraphs 40, list items 59.
 */

import type { Prepared } from "../file-io/index.js";

/** Half the smallest per-block state measured (23.9 B, an `.md` `---`). */
export const MIN_STATE_BYTES_PER_BLOCK = 12;

/**
 * Lower bound on the state bytes `prepared` will populate into. `.docx` is
 * bounded by its own size gate and the post-populate measurement, so it
 * returns 0 here.
 */
export function minimumStateBytes(prepared: Prepared): number {
  // `.pmd` is parsed in the worker, which refuses a tree with too many blocks
  // itself; scanning its untrusted text here would be main-thread work.
  if (prepared.format === "docx" || prepared.format === "pmd") return 0;
  if (prepared.format === "md") {
    return minimumMarkdownBlocks(prepared.content) * MIN_STATE_BYTES_PER_BLOCK;
  }
  return minimumPlaintextStateBytes(prepared.content);
}

/**
 * Plaintext (`.txt`, `.html`): `populateYDoc` makes one block per line, and
 * keeps each line's text minus at most a `### ` prefix and its `\r\n` (6 bytes).
 */
function minimumPlaintextStateBytes(content: string): number {
  if (content.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    // `\n`, or a lone `\r` (`toLf` makes it a line break too).
    if (c === 10 || (c === 13 && content.charCodeAt(i + 1) !== 10)) lines++;
  }
  const text = Math.max(0, Buffer.byteLength(content) - 6 * lines);
  return lines * MIN_STATE_BYTES_PER_BLOCK + text;
}

interface Fence {
  char: string;
  length: number;
}

interface ScanState {
  prevBlank: boolean;
  /** The previous line was a plain line that began a block (a table header candidate). */
  prevHeaderCandidate: string | null;
  /** The delimiter of the previous line's ordered-list marker. */
  prevOrderedDelim: string | null;
  /** A fence opened at column 0, so never inside a container. */
  fence: Fence | null;
  /** HTML blocks of kinds 1–5 end at a marker, kinds 6–7 at a blank line. */
  htmlEnd: ((rest: string) => boolean) | null;
  htmlUntilBlank: boolean;
  inTable: boolean;
  /**
   * A fence or HTML block opened inside a container (a list item, a
   * blockquote, or under 1–3 columns of indent that may belong to one). Where
   * it ends depends on the container, which this scan does not track, so every
   * line counts zero until one that certainly ends every container: a
   * column-0 line after a blank line, or a column-0 fence or HTML opener
   * (`endsSuspension`).
   */
  suspended: boolean;
}

/*
 * Every regex here is linear: no two adjacent quantified runs can match the
 * same character, so a failed match backtracks in O(n), never O(n²). The scan
 * runs on every line of every `.md` open and reload, synchronously, and a
 * quadratic pattern let one long line of `>` or spaces stall the server for
 * seconds (#2621 review). `tests/server/block-count.test.ts` runs every regex
 * literal in this file against 100,000-character runs. Where a pattern would
 * need two overlapping runs, the scan is written by hand instead.
 */
const BLANK = /^[ \t]*$/;
const INDENTED = /^(?: {4}| {0,3}\t)/;
const FRONT_MATTER = /^(-{3}|\+{3})[ \t]*$/;
const HTML_START = /^ {0,3}<[A-Za-z!?/]/;
/*
 * Each HTML block kind's opener and its end, as micromark reads them. The end
 * is searched only AFTER the opener, so an opener cannot close itself (`<?>`
 * does not end at its own `?>`). Ending later than micromark only undercounts;
 * ending earlier would count lines still inside the block. So a comment ends
 * at `-->` alone: CommonMark (and micromark) do not end one at the HTML
 * tokenizer's `--!>`, and accepting it would resume counting inside a block
 * that is still open. This is block counting, never HTML sanitising.
 */
const HTML_ENDS: Array<[RegExp, (rest: string) => boolean]> = [
  [
    /^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i,
    (rest) => /<\/(?:script|pre|style|textarea)>/i.test(rest),
  ],
  [/^ {0,3}<!--/, (rest) => rest.includes("-->")],
  [/^ {0,3}<\?/, (rest) => rest.includes("?>")],
  [/^ {0,3}<![A-Za-z]/, (rest) => rest.includes(">")],
  [/^ {0,3}<!\[CDATA\[/, (rest) => rest.includes("]]>")],
];
const BULLET = /^ {0,3}[-*+][ \t]+\S/;
const ORDERED = /^ {0,3}(\d{1,9})([.)])[ \t]+\S/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const DELIMITER_CELL = /^:?-+:?$/;

/**
 * Lower bound on the `Y.XmlElement`s `mdastToYDoc` builds from `markdown`.
 * Every top-level mdast block becomes at least one element, a list item two
 * (the item and its required child) and a table row two (the row and a cell).
 */
export function minimumMarkdownBlocks(markdown: string): number {
  const lines = markdown.split(/\r\n|\r|\n/);
  const state: ScanState = {
    prevBlank: true,
    prevHeaderCandidate: null,
    prevOrderedDelim: null,
    fence: null,
    htmlEnd: null,
    htmlUntilBlank: false,
    inTable: false,
    suspended: false,
  };
  let blocks = 0;
  const first = FRONT_MATTER.exec(lines[0] ?? "");
  let start = 0;
  if (first) {
    // Front matter runs to its closer and may hold blank lines; one block.
    const closer = lines.findIndex((l, i) => i > 0 && l.trimEnd() === first[1]);
    if (closer > 0) {
      blocks = 1;
      start = closer + 1;
      state.prevBlank = false;
    }
  }
  for (let i = start; i < lines.length; i++) blocks += scanLine(lines[i], state);
  return blocks;
}

/** Blocks a line certainly starts, updating the scan state. */
function scanLine(line: string, state: ScanState): number {
  if (state.fence) {
    if (closesFence(line, state.fence)) state.fence = null;
    return endLine(state, false, null, null, 0);
  }
  if (state.htmlEnd) {
    if (state.htmlEnd(line)) state.htmlEnd = null;
    return endLine(state, false, null, null, 0);
  }
  if (BLANK.test(line)) {
    state.htmlUntilBlank = false;
    state.inTable = false;
    return endLine(state, true, null, null, 0);
  }
  if (state.suspended && !endsSuspension(line, state.prevBlank)) {
    return endLine(state, false, null, null, 0);
  }
  state.suspended = false;
  if (state.htmlUntilBlank) return endLine(state, false, null, null, 0);
  if (INDENTED.test(line)) return endLine(state, false, null, null, 0);
  return scanBlockStart(line, state);
}

/**
 * Whether `line` certainly ends every container: a column-0 line after a blank
 * line (a list item needs its indent, a blockquote its `>`, and a blank line
 * ends lazy continuation), or a column-0 fence or HTML opener of kinds 1–5,
 * which cannot be a lazy paragraph line and so closes whatever was open.
 */
function endsSuspension(line: string, prevBlank: boolean): boolean {
  if (line[0] === " " || line[0] === "\t") return false;
  if (prevBlank) return true;
  return fenceAt(line, 0) !== null || HTML_ENDS.some(([open]) => open.test(line));
}

function scanBlockStart(line: string, state: ScanState): number {
  if (opensHiddenBlockInContainer(line)) {
    state.suspended = true;
    state.inTable = false;
    return endLine(state, false, null, null, state.prevBlank ? 1 : 0);
  }
  const fence = fenceAt(line, 0);
  if (fence) {
    state.fence = fence;
    state.inTable = false;
    return endLine(state, false, null, null, 1);
  }
  if (HTML_START.test(line)) {
    state.inTable = false;
    const kind = HTML_ENDS.map(([open, end]) => [open.exec(line), end] as const).find(
      ([m]) => m !== null,
    );
    if (kind === undefined) state.htmlUntilBlank = true;
    else if (!kind[1](line.slice(kind[0]?.[0].length ?? 0))) state.htmlEnd = kind[1];
    return endLine(state, false, null, null, state.prevBlank ? 1 : 0);
  }
  if (state.prevHeaderCandidate !== null && isTableDelimiter(line, state.prevHeaderCandidate)) {
    state.inTable = true;
    return endLine(state, false, null, null, 0);
  }
  return scanPlainLine(line, state);
}

function scanPlainLine(line: string, state: ScanState): number {
  // Only a row that starts with a pipe stays in the table: anything else may
  // be a block that interrupts it, after which the rows are paragraph text.
  if (state.inTable && line.trimStart().startsWith("|")) {
    return endLine(state, false, null, null, 2);
  }
  state.inTable = false;
  if (BULLET.test(line)) {
    return endLine(state, false, null, null, isThematicBreak(line) ? 1 : 2);
  }
  const ordered = ORDERED.exec(line);
  if (ordered) {
    const continues = state.prevOrderedDelim === ordered[2];
    const opens = state.prevBlank || ordered[1] === "1" || continues;
    // Only a line that really is an item lets the next one continue the list.
    return opens
      ? endLine(state, false, null, ordered[2], 2)
      : endLine(state, false, null, null, 0);
  }
  if (ATX_HEADING.test(line)) return endLine(state, false, null, null, 1);
  // A table's header must sit at column 0 outside any container: one under a
  // `>` or an indent may belong to a blockquote or list item whose delimiter
  // row would then be a lazy paragraph line, and its "rows" paragraph text.
  const topLevel = line[0] !== " " && line[0] !== ">";
  const candidate = state.prevBlank && topLevel && line.includes("|") ? line : null;
  return endLine(state, false, candidate, null, state.prevBlank ? 1 : 0);
}

function endLine(
  state: ScanState,
  blank: boolean,
  headerCandidate: string | null,
  orderedDelim: string | null,
  blocks: number,
): number {
  state.prevBlank = blank;
  state.prevHeaderCandidate = headerCandidate;
  state.prevOrderedDelim = orderedDelim;
  return blocks;
}

/** The fence a run of three or more backticks or tildes at `at` opens, if any. */
function fenceAt(line: string, at: number): Fence | null {
  const char = line[at];
  if (char !== "`" && char !== "~") return null;
  let end = at;
  while (line[end] === char) end++;
  if (end - at < 3) return null;
  // A backtick fence's info string may not hold a backtick.
  if (char === "`" && line.includes("`", end)) return null;
  return { char, length: end - at };
}

/** Index of the first character in `line` from `at` that is not one of `chars`. */
function skipChars(line: string, at: number, chars: string): number {
  let i = at;
  while (i < line.length && chars.includes(line[i])) i++;
  return i;
}

/** End of a list marker (`-`, `*`, `+`, or 1–9 digits and `.`/`)`) at `at`, followed by a space or tab. */
function listMarkerEnd(line: string, at: number): number {
  let end = at;
  if ("-*+".includes(line[at] ?? "\n")) end = at + 1;
  else {
    end = skipChars(line, at, "0123456789");
    if (end === at || end - at > 9 || !".)".includes(line[end] ?? "\n")) return at;
    end++;
  }
  return line[end] === " " || line[end] === "\t" ? end : at;
}

/**
 * Whether `line` opens a fence or an HTML block under a container prefix (any
 * run of `>`, list markers, spaces and tabs before it). Written by hand: as a
 * regex the prefix needs overlapping runs, which backtrack quadratically.
 */
function opensHiddenBlockInContainer(line: string): boolean {
  let i = 0;
  for (;;) {
    i = skipChars(line, i, " \t>");
    const marker = listMarkerEnd(line, i);
    if (marker === i) break;
    i = marker;
  }
  if (i === 0) return false;
  return fenceAt(line, i) !== null || HTML_START.test(line.slice(i));
}

/** CommonMark's closer for a column-0 fence: 0–3 spaces, the run, then only spaces and tabs. */
function closesFence(line: string, fence: Fence): boolean {
  const start = skipChars(line, 0, " ");
  if (start > 3) return false;
  const end = skipChars(line, start, fence.char);
  if (end - start < fence.length) return false;
  return skipChars(line, end, " \t") === line.length;
}

/** `^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$`, scanned by hand (the regex is quadratic). */
function isThematicBreak(line: string): boolean {
  const start = skipChars(line, 0, " ");
  const char = line[start];
  if (start > 3 || (char !== "-" && char !== "*" && char !== "_")) return false;
  let marks = 0;
  for (let i = start; i < line.length; i++) {
    if (line[i] === char) marks++;
    else if (line[i] !== " " && line[i] !== "\t") return false;
  }
  return marks >= 3;
}

/**
 * GFM: a delimiter row with a pipe, and as many cells as the header row. Each
 * cell, between pipes and trimmed of spaces and tabs, is `:?-+:?`; split by
 * hand, because as one regex the cell padding runs overlap.
 */
function isTableDelimiter(line: string, header: string): boolean {
  if (!line.includes("|") || skipChars(line, 0, " ") > 3) return false;
  let row = trimSpaceTab(line);
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  const cells = row.split("|");
  if (!cells.every((cell) => DELIMITER_CELL.test(trimSpaceTab(cell)))) return false;
  return cells.length === cellCount(header);
}

function trimSpaceTab(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t")) start++;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(start, end);
}

function cellCount(row: string): number {
  const trimmed = row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).length;
}
