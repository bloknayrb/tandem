/**
 * Merging a source view's edits with what happened to the document meanwhile
 * (Claude edited it, or another window did): a three-way merge by line, from
 * the text the edits started from. Pure, and about lines of text only, so it
 * serves any format edited as source.
 */

import { diffArrays } from "diff";

/** One place both sides changed, each its own way. */
export interface Clash {
  mine: string;
  theirs: string;
}

export interface SourceMerge {
  /** With my lines where the two clash, and with theirs. The same text where they don't. */
  mine: string;
  theirs: string;
  /** Where both sides changed the same lines. */
  clashes: Clash[];
  /**
   * Whether a side changed a line that decides how the lines after it read: a
   * code fence, a formula block, HTML, a front matter fence; or the definition
   * of a label the other side's changes have too. Each side's own
   * text is sound; the two together may not be, so someone should look.
   */
  reshapes: boolean;
}

/** `lines` in place of the base's lines from `start` up to `end`. */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/** Past this, the two texts count as different throughout. The window waits for two of them. */
const DIFF_TIMEOUT_MS = 1000;

const splitLines = (text: string): string[] => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // The empty piece after a final line ending, so that text ending in one and
  // the same text without it have the same last line.
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

const joinLines = (lines: string[]): string => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);

const sameLines = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((line, i) => line === b[i]);

function hunksOf(base: string[], side: string[]): Hunk[] {
  const parts = diffArrays(base, side, { timeout: DIFF_TIMEOUT_MS });
  if (!parts) return [{ start: 0, end: base.length, lines: side }];
  const hunks: Hunk[] = [];
  let at = 0;
  let open: Hunk | null = null;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      at += part.value.length;
      open = null;
      continue;
    }
    if (!open) {
      open = { start: at, end: at, lines: [] };
      hunks.push(open);
    }
    if (part.added) open.lines.push(...part.value);
    else {
      at += part.value.length;
      open.end = at;
    }
  }
  return hunks;
}

/** Whether two changes are to the same lines. Neighbors are not: both stand. */
const overlaps = (a: Hunk, b: Hunk): boolean => a.start < b.end && b.start < a.end;

const inserts = (hunk: Hunk): boolean => hunk.start === hunk.end;

const sameInsertionPoint = (a: Hunk, b: Hunk): boolean =>
  inserts(a) && inserts(b) && a.start === b.start;

/** Whether `lines` holds `run` as it is, unbroken. */
const holds = (lines: string[], run: string[]): boolean =>
  lines.some((_, i) => sameLines(lines.slice(i, i + run.length), run));

/**
 * Two insertions at one place, as one: both, one after the other, or the longer
 * where it holds the other. `null` where they share a line of text otherwise,
 * so that putting in both would say it twice.
 */
function bothInsertions(mine: string[], theirs: string[]): string[] | null {
  if (holds(mine, theirs)) return mine;
  if (holds(theirs, mine)) return theirs;
  const shared = new Set(mine.filter((line) => line.trim() !== ""));
  return theirs.some((line) => shared.has(line)) ? null : [...mine, ...theirs];
}

/** One side's text for the base's lines from `start` to `end`, given its changes there. */
function sideText(base: string[], hunks: Hunk[], start: number, end: number): string[] {
  const out: string[] = [];
  let at = start;
  for (const hunk of hunks) {
    out.push(...base.slice(at, hunk.start), ...hunk.lines);
    at = hunk.end;
  }
  out.push(...base.slice(at, end));
  return out;
}

/** A line that opens or closes something, past any quote marks, indent, or list marker. */
const DELIMITER =
  /```|~~~|\$\$|<!--|--!?>|^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(?:<(?:[!?]|\/?[a-z][\w-]*(?:[\s/>]|$))|:::|(?:-{3,}|\+{3,}|\.{3,})\s*$)/i;

function changesDelimiter(base: string[], hunks: Hunk[]): boolean {
  return hunks.some((hunk) => {
    const before = base.slice(hunk.start, hunk.end).filter((line) => DELIMITER.test(line));
    return !sameLines(
      before,
      hunk.lines.filter((line) => DELIMITER.test(line)),
    );
  });
}

/** A link, picture, or footnote definition: every `[label]` in the document reads by it. */
const DEFINITION = /^[\s>]*(\[[^\]]+\]):/;

/** Whether `side` adds or removes the definition of a label that stands in lines `other` changed. */
function changesMeaning(base: string[], side: Hunk[], other: Hunk[]): boolean {
  const changed = (hunks: Hunk[]) =>
    hunks.flatMap((hunk) => [...base.slice(hunk.start, hunk.end), ...hunk.lines]);
  const labels = changed(side).flatMap((line) => DEFINITION.exec(line)?.[1]?.toLowerCase() ?? []);
  if (labels.length === 0) return false;
  const text = changed(other).join("\n").toLowerCase();
  return labels.some((label) => text.includes(label));
}

/** The changes, of either side's, that reach into one another, and the lines they cover. */
interface Group extends Hunk {
  mine: Hunk[];
  theirs: Hunk[];
}

/** Takes the next group off the front of both lists. */
function nextGroup(left: Hunk[], right: Hunk[]): Group {
  const first = earlier(left[0], right[0]);
  const group: Group = { ...first, lines: [], mine: [], theirs: [] };
  const take = (from: Hunk[], into: Hunk[]): boolean => {
    const hunk = from[0];
    if (!hunk) return false;
    if (hunk !== first && !overlaps(hunk, group) && !sameInsertionPoint(hunk, group)) return false;
    from.shift();
    into.push(hunk);
    group.end = Math.max(group.end, hunk.end);
    return true;
  };
  while (take(left, group.mine) || take(right, group.theirs));
  return group;
}

/** The text both sides can stand behind for a group, or `null` where they clash. */
function agreed(group: Group, mine: string[], theirs: string[]): string[] | null {
  if (group.theirs.length === 0 || sameLines(mine, theirs)) return mine;
  if (group.mine.length === 0) return theirs;
  return inserts(group) ? bothInsertions(mine, theirs) : null;
}

/**
 * `mine` and `theirs`, both made from `base`, as one text. A change both sides
 * made alike goes in once. Where they changed the same lines differently, the
 * place is listed, and the text comes both ways.
 */
export function mergeSource(base: string, mine: string, theirs: string): SourceMerge {
  const baseLines = splitLines(base);
  const left = hunksOf(baseLines, splitLines(mine));
  const right = hunksOf(baseLines, splitLines(theirs));
  const bothChanged = left.length > 0 && right.length > 0;
  const reshapes =
    bothChanged &&
    ([left, right].some((side) => changesDelimiter(baseLines, side)) ||
      changesMeaning(baseLines, left, right) ||
      changesMeaning(baseLines, right, left));

  const out: Record<"mine" | "theirs", string[]> = { mine: [], theirs: [] };
  const clashes: Clash[] = [];
  let at = 0;
  const put = (lines: string[], other = lines): void => {
    out.mine.push(...lines);
    out.theirs.push(...other);
  };
  while (left.length > 0 || right.length > 0) {
    const group = nextGroup(left, right);
    put(baseLines.slice(at, group.start));
    at = group.end;
    const here = sideText(baseLines, group.mine, group.start, group.end);
    const there = sideText(baseLines, group.theirs, group.start, group.end);
    const text = agreed(group, here, there);
    if (text) put(text);
    else {
      put(here, there);
      clashes.push({ mine: here.join("\n"), theirs: there.join("\n") });
    }
  }
  put(baseLines.slice(at));
  return { mine: joinLines(out.mine), theirs: joinLines(out.theirs), clashes, reshapes };
}

/** The change that comes first; at one place, an insertion goes in before what follows it. */
function earlier(a: Hunk | undefined, b: Hunk | undefined): Hunk {
  if (!a || !b) return (a ?? b) as Hunk;
  if (a.start !== b.start) return a.start < b.start ? a : b;
  return inserts(b) && !inserts(a) ? b : a;
}

/** Where a caret at `caret` in `before` belongs in `after`: beside the same text. */
export function moveCaret(before: string, after: string, caret: number): number {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  if (caret <= head) return caret;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  const fromEnd = before.length - caret;
  return fromEnd <= tail ? after.length - fromEnd : after.length - tail;
}
