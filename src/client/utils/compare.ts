/**
 * The rows the compare views show (ADR-057, PR 4): a line diff of another
 * version (a backup, or the file on disk) against the document as it is now,
 * as one column (`buildDiffRows`) or two (`buildSideRows`). Pure, so it is
 * tested without a DOM.
 *
 * Bounded three times: `diffLines` gives up after `timeoutMs` (it then
 * answers `null`, "too different to compare here"); word-level highlighting
 * is worked out only for a line pair short enough to be cheap, and only until
 * a total budget is spent; and at most `MAX_DIFF_ROWS` rows are returned,
 * the rest counted in a final `more` row, so the view never mounts an
 * unbounded number of lines.
 */

import { type ChangeObject, diffLines, diffWordsWithSpace } from "diff";

/** A piece of a changed line; `changed` marks the words that differ. */
export interface DiffSegment {
  text: string;
  changed: boolean;
}

export type DiffRow =
  /** In both versions. */
  | { kind: "same"; text: string }
  /** Only in the other version (a backup, or the file on disk). */
  | { kind: "remove"; text: string; segments?: DiffSegment[] }
  /** Only in the document now. */
  | { kind: "add"; text: string; segments?: DiffSegment[] }
  /** `count` unchanged lines not shown. */
  | { kind: "gap"; count: number }
  /** `count` further lines past `MAX_DIFF_ROWS` rows, not shown (a hidden gap counts its lines). */
  | { kind: "more"; count: number };

/** One side of a side-by-side row. */
export interface SideCell {
  text: string;
  segments?: DiffSegment[];
}

export type SideRow =
  /** In both versions. */
  | { kind: "same"; text: string }
  /** A difference: the other version's line, the document's, or both. Never neither. */
  | { kind: "change"; other?: SideCell; current?: SideCell }
  | { kind: "gap"; count: number }
  /** `count` further lines past `MAX_DIFF_ROWS` rows, not shown (both sides' lines count, as in one column). */
  | { kind: "more"; count: number };

/** Unchanged lines kept around each change. */
export const DIFF_CONTEXT_LINES = 3;
/** The most rows returned; the rest are counted in one `more` row. */
export const MAX_DIFF_ROWS = 2000;
/** A line pair longer than this gets no word-level highlight. */
const WORD_DIFF_MAX_CHARS = 2000;
/** Characters word-diffed in total; past it, changed lines are shown whole. */
const WORD_DIFF_BUDGET_CHARS = 200_000;
/**
 * Time all word diffs together may take. A character budget bounds input, not
 * work (a word diff of two very different lines is roughly quadratic), so the
 * highlighting also shares one deadline and stops when it passes.
 */
const WORD_DIFF_BUDGET_MS = 300;
/** How long the line diff may run before giving up. */
const DEFAULT_TIMEOUT_MS = 1500;

/** The lines of one diff change, without the empty string after a final newline. */
function linesOf(value: string): string[] {
  const lines = value.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Word segments for a removed/added line pair, one side each; undefined when it ran out of time. */
function wordSegments(
  oldLine: string,
  newLine: string,
  timeout: number,
): [DiffSegment[], DiffSegment[]] | undefined {
  const parts = diffWordsWithSpace(oldLine, newLine, { timeout });
  if (parts === undefined) return undefined;
  const before: DiffSegment[] = [];
  const after: DiffSegment[] = [];
  for (const p of parts) {
    if (!p.added) before.push({ text: p.value, changed: Boolean(p.removed) });
    if (!p.removed) after.push({ text: p.value, changed: Boolean(p.added) });
  }
  return [before, after];
}

/** The diff as both views read it: unchanged runs already collapsed, a removed run joined to the added run after it. */
type Block =
  | { kind: "same"; lines: string[] }
  | { kind: "gap"; count: number }
  | { kind: "change"; removed: string[]; added: string[] };

/** An unchanged run, keeping `DIFF_CONTEXT_LINES` next to a change on each side. */
function unchangedBlocks(lines: string[], first: boolean, last: boolean): Block[] {
  const keepBefore = first ? 0 : DIFF_CONTEXT_LINES;
  const keepAfter = last ? 0 : DIFF_CONTEXT_LINES;
  if (lines.length <= keepBefore + keepAfter + 1) return [{ kind: "same", lines }];
  return [
    { kind: "same", lines: lines.slice(0, keepBefore) },
    { kind: "gap", count: lines.length - keepBefore - keepAfter },
    { kind: "same", lines: lines.slice(lines.length - keepAfter) },
  ];
}

/** `null` when the line diff gave up within `timeoutMs`; empty when nothing differs. */
function diffBlocks(other: string, current: string, timeoutMs: number): Block[] | null {
  // A difference only in the final newline is not shown: the rows drop the
  // newline, so it would read as a line removed and re-added unchanged.
  const changes: ChangeObject<string>[] | undefined = diffLines(other, current, {
    timeout: timeoutMs,
    ignoreNewlineAtEof: true,
  });
  if (changes === undefined) return null;
  if (!changes.some((c) => c.added || c.removed)) return [];
  const blocks: Block[] = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const lines = linesOf(c.value);
    if (c.removed) {
      const next = changes[i + 1];
      const added = next?.added ? linesOf(next.value) : [];
      if (next?.added) i++;
      blocks.push({ kind: "change", removed: lines, added });
    } else if (c.added) {
      blocks.push({ kind: "change", removed: [], added: lines });
    } else {
      blocks.push(...unchangedBlocks(lines, i === 0, i === changes.length - 1));
    }
  }
  return blocks;
}

type WordPair = [DiffSegment[], DiffSegment[]] | undefined;

/**
 * Highlights the words of an equal-sized replaced run, line by line, until the
 * shared character budget or deadline is spent. Runs of different lengths get
 * none: which line became which is not known.
 */
function wordHighlighter(
  wordTimeoutMs: number,
): (removed: string[], added: string[]) => WordPair[] {
  let budget = WORD_DIFF_BUDGET_CHARS;
  let deadline = Date.now() + wordTimeoutMs;
  return (removed, added) => {
    if (removed.length !== added.length) return [];
    return removed.map((line, k) => {
      const size = line.length + added[k].length;
      if (size > WORD_DIFF_MAX_CHARS || size > budget) return undefined;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      budget -= size;
      const seg = wordSegments(line, added[k], left);
      // Out of time: no further pair is highlighted either.
      if (seg === undefined) deadline = 0;
      return seg;
    });
  };
}

/** Rows up to `MAX_DIFF_ROWS`; the rest are only counted, never built. */
function cappedRows<Row extends { kind: string }>() {
  const rows: (Row | { kind: "more"; count: number })[] = [];
  let hidden = 0;
  return {
    get full() {
      return rows.length >= MAX_DIFF_ROWS;
    },
    emit(row: Row, lines = 1) {
      if (rows.length < MAX_DIFF_ROWS) rows.push(row);
      else hidden += lines;
    },
    hide(lines: number) {
      hidden += lines;
    },
    done() {
      if (hidden > 0) rows.push({ kind: "more", count: hidden });
      return rows;
    },
  };
}

/**
 * The display rows for `other` against `current` in one column, unchanged runs
 * collapsed to `DIFF_CONTEXT_LINES` around each change. `null` when the diff
 * gave up (the versions are too different to compare within `timeoutMs`). An
 * empty array means no differences.
 */
export function buildDiffRows(
  other: string,
  current: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  wordTimeoutMs: number = WORD_DIFF_BUDGET_MS,
): DiffRow[] | null {
  const blocks = diffBlocks(other, current, timeoutMs);
  if (blocks === null) return null;
  const words = wordHighlighter(wordTimeoutMs);
  const out = cappedRows<DiffRow>();
  for (const b of blocks) {
    if (b.kind === "gap") {
      out.emit(b, b.count);
    } else if (b.kind === "same") {
      for (const text of b.lines) out.emit({ kind: "same", text });
    } else if (out.full) {
      out.hide(b.removed.length + b.added.length);
    } else {
      const pairs = words(b.removed, b.added);
      b.removed.forEach((text, k) => out.emit({ kind: "remove", text, segments: pairs[k]?.[0] }));
      b.added.forEach((text, k) => out.emit({ kind: "add", text, segments: pairs[k]?.[1] }));
    }
  }
  return out.done();
}

/**
 * The same comparison in two columns: a replaced run's lines sit level, the
 * shorter side running out first. Paired before the cap is applied, so a large
 * replacement shows both sides of what fits, never one full column beside an
 * empty one. `null` and empty mean what they do for `buildDiffRows`.
 */
export function buildSideRows(
  other: string,
  current: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  wordTimeoutMs: number = WORD_DIFF_BUDGET_MS,
): SideRow[] | null {
  const blocks = diffBlocks(other, current, timeoutMs);
  if (blocks === null) return null;
  const words = wordHighlighter(wordTimeoutMs);
  const out = cappedRows<SideRow>();
  const cell = (lines: string[], k: number, segments?: DiffSegment[]): SideCell | undefined =>
    k < lines.length ? { text: lines[k], segments } : undefined;
  for (const b of blocks) {
    if (b.kind === "gap") {
      out.emit(b, b.count);
      continue;
    }
    if (b.kind === "same") {
      for (const text of b.lines) out.emit({ kind: "same", text });
      continue;
    }
    if (out.full) {
      out.hide(b.removed.length + b.added.length);
      continue;
    }
    const height = Math.max(b.removed.length, b.added.length);
    const pairs = words(b.removed, b.added);
    for (let k = 0; k < height; k++) {
      const left = cell(b.removed, k, pairs[k]?.[0]);
      const right = cell(b.added, k, pairs[k]?.[1]);
      out.emit({ kind: "change", other: left, current: right }, left && right ? 2 : 1);
    }
  }
  return out.done();
}
