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
  if (prepared.format === "docx") return 0;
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
  /** Column the opening run started at; a closer may sit up to 3 past it. */
  indent: number;
}

interface ScanState {
  prevBlank: boolean;
  /** The previous line was a plain line that began a block (a table header candidate). */
  prevHeaderCandidate: string | null;
  /** The delimiter of the previous line's ordered-list marker. */
  prevOrderedDelim: string | null;
  fence: Fence | null;
  /** HTML blocks of kinds 1–5 end at a marker, kinds 6–7 at a blank line. */
  htmlEnd: RegExp | null;
  htmlUntilBlank: boolean;
  inTable: boolean;
}

const BLANK = /^[ \t]*$/;
const INDENTED = /^(?: {4}| {0,3}\t)/;
const FENCE_OPEN = /^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?[ \t>]*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^([ \t>]*)(`{3,}|~{3,})[ \t]*$/;
const FRONT_MATTER = /^(-{3}|\+{3})[ \t]*$/;
const HTML_START = /^ {0,3}<[A-Za-z!?/]/;
const HTML_ENDS: Array<[RegExp, RegExp]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
];
const BULLET = /^ {0,3}[-*+][ \t]+\S/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ORDERED = /^ {0,3}(\d{1,9})([.)])[ \t]+\S/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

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
    if (state.htmlEnd.test(line)) state.htmlEnd = null;
    return endLine(state, false, null, null, 0);
  }
  if (BLANK.test(line)) {
    state.htmlUntilBlank = false;
    state.inTable = false;
    return endLine(state, true, null, null, 0);
  }
  if (state.htmlUntilBlank) return endLine(state, false, null, null, 0);
  if (INDENTED.test(line)) return endLine(state, false, null, null, 0);
  return scanBlockStart(line, state);
}

function scanBlockStart(line: string, state: ScanState): number {
  const fence = FENCE_OPEN.exec(line);
  if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
    state.fence = { char: fence[2][0], length: fence[2].length, indent: fence[1].length };
    return endLine(state, false, null, null, BULLET.test(line) ? 2 : 1);
  }
  if (HTML_START.test(line)) {
    const end = HTML_ENDS.find(([open]) => open.test(line))?.[1];
    if (end === undefined) state.htmlUntilBlank = true;
    else if (!end.test(line.replace(/^ {0,3}<!?-?-?/, ""))) state.htmlEnd = end;
    return endLine(state, false, null, null, state.prevBlank ? 1 : 0);
  }
  if (state.prevHeaderCandidate !== null && isTableDelimiter(line, state.prevHeaderCandidate)) {
    state.inTable = true;
    return endLine(state, false, null, null, 0);
  }
  return scanPlainLine(line, state);
}

function scanPlainLine(line: string, state: ScanState): number {
  if (BULLET.test(line) && !THEMATIC_BREAK.test(line)) return endLine(state, false, null, null, 2);
  const ordered = ORDERED.exec(line);
  if (ordered) {
    const continues = state.prevOrderedDelim === ordered[2];
    const opens = state.prevBlank || ordered[1] === "1" || continues;
    // Only a line that really is an item lets the next one continue the list.
    return opens
      ? endLine(state, false, null, ordered[2], 2)
      : endLine(state, false, null, null, 0);
  }
  if (state.inTable) return endLine(state, false, null, null, 2);
  if (ATX_HEADING.test(line)) return endLine(state, false, null, null, 1);
  const candidate = state.prevBlank && line.includes("|") ? line : null;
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

function closesFence(line: string, fence: Fence): boolean {
  const m = FENCE_CLOSE.exec(line);
  if (!m) return false;
  return m[2][0] === fence.char && m[2].length >= fence.length && m[1].length <= fence.indent + 3;
}

/** GFM: a delimiter row with a pipe, and as many cells as the header row. */
function isTableDelimiter(line: string, header: string): boolean {
  if (!line.includes("|") || !TABLE_DELIMITER.test(line)) return false;
  return cellCount(line) === cellCount(header);
}

function cellCount(row: string): number {
  const trimmed = row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).length;
}
