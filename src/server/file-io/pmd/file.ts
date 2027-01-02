/**
 * Read and write a whole PMD file: the entry points for opening and saving
 * `.pmd` (the editor's format adapter calls them from the PR that wires
 * `.pmd` in; until then only the tests do).
 *
 * `loadPmd` returns the body as mdast for the editor and nothing else: the
 * other sections (meta, style, assets, layout, form, comments, signature) never
 * enter the Y.Doc and so never reach a client or a Claude-facing read.
 *
 * `savePmd` takes the file as it is on disk now and the edited body, and
 * returns the new file. Everything but the body is carried from disk; the
 * comments section has its `at`/`quote` attributes remapped; a recorded layout
 * is dropped once the body or comments change (LAYOUT 10.3: a program that
 * changes another section records the layout again or takes it out).
 */
import type { Root, RootContent } from "mdast";
import { htmlCloser } from "../../../shared/pmd/html.js";
import { declaredIds } from "./anchor.js";
import {
  isCloserLine,
  isDirectiveOpen,
  type ParseBodyOptions,
  type PmdBlock,
  type PmdIssue,
  parseBody,
  type SrcLine,
} from "./blocks.js";
import { keyOf } from "./canon.js";
import { type CommentRemapCounts, remapComments } from "./comments.js";
import {
  bodyText,
  getSection,
  PMD_SUPPORTED_VERSION,
  type PmdConditions,
  type PmdContainer,
  type PmdContainerError,
  parseContainer,
  reservedLineAt,
  type StaleNotice,
  serializeContainer,
  withoutStale,
  withSection,
} from "./container.js";
import { type FormAnswer, saveAnswers } from "./form-answers.js";
import { openersAtTop, sameSections, verifyWritten } from "./gate.js";
import { pushAll } from "./push-all.js";
import { mergeBody, PmdSaveError, type SaveBodyResult } from "./save.js";
import { textSignature } from "./signature.js";
import { strayClosers, withoutStrays } from "./stray-closers.js";

export type PmdNotice =
  | StaleNotice
  | { kind: "marks-dropped" }
  /** The file reads back with the same text in a different block structure. */
  | { kind: "reshaped" }
  | { kind: "directive-closed"; count: number }
  /** HTML blocks that never ended got their end marker, so what follows stays its own. */
  | { kind: "html-closed"; count: number }
  /** Closers of nested directives whose opening line was deleted were removed. */
  | { kind: "directive-unwrapped"; count: number }
  /** A closing line this edit left with nothing to close, which could not be taken out. */
  | { kind: "stray-closer"; count: number }
  | { kind: "answers-removed"; count: number }
  | { kind: "answers-restored"; count: number }
  /**
   * This save made `count` ids declared more than once that were not before
   * (e.g. a heading pasted with its `{#id}`).
   */
  | { kind: "duplicate-ids"; count: number }
  | { kind: "comments-remapped"; counts: CommentRemapCounts };

export class PmdFileError extends Error {
  constructor(
    readonly detail: PmdContainerError | { code: "unsafe-on-disk"; conditions: PmdConditions },
  ) {
    super(describePmdFileError(detail));
    this.name = "PmdFileError";
  }
}

/**
 * The user-facing sentence for a file Tandem can't read or merge into. It can
 * reach Claude (a refused open or save), so it echoes no file text beyond a
 * short version number and a line number.
 */
export function describePmdFileError(d: PmdFileError["detail"]): string {
  switch (d.code) {
    case "not-pmd":
      return "This is not a Portable Markdown file: its first line is not a %PMD- header.";
    case "unsupported-version":
      return `This file is written for ${d.version.length <= 9 ? `Portable Markdown ${d.version}` : "a newer Portable Markdown"}; Tandem reads ${PMD_SUPPORTED_VERSION}.`;
    case "bad-container":
      return `This Portable Markdown file's structure is not valid (line ${d.line}: ${d.reason}).`;
    case "unsafe-on-disk":
      return "This Portable Markdown file has a byte-order mark or carriage returns, or does not end with exactly `%PMD:end` and one line end, so Tandem will not overwrite it.";
  }
}

export interface LoadedPmd {
  tree: Root;
  issues: PmdIssue[];
  conditions: PmdConditions;
  /** What the body reads as, for `fileHoldsHiddenText`. */
  reads: string[];
}

export function loadPmd(text: string, opts?: Pick<ParseBodyOptions, "asBefore8">): LoadedPmd {
  const parsed = parseContainer(text);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const body = parseBody(bodyText(parsed.container), opts);
  return {
    tree: { type: "root", children: body.blocks.map((b) => b.node) } as Root,
    issues: body.issues,
    conditions: parsed.conditions,
    reads: body.reads,
  };
}

/** Escape any content line that would read as a section marker (SPEC 2). */
function guardMarkers(lines: string[]): string[] {
  return lines.map((l) => (l.startsWith("%PMD:") ? `\\${l}` : l));
}

interface Closed {
  lines: string[];
  lineMap: Map<number, number>;
  count: number;
  /** The change reads back as the same text in a different block structure. */
  reshaped?: boolean;
}

/**
 * Each line of a body that a leaf block holds, by line number, as its
 * container sees it: a line inside a quote or list item without the `> ` or
 * indent before it.
 */
function relativeLines(body: string): Map<number, SrcLine> {
  const out = new Map<number, SrcLine>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "quote") visit(b.children);
      else if (b.kind === "list") for (const it of b.items) visit(it.children);
      else for (const l of b.lines) out.set(l.abs, l);
    }
  };
  visit(parseBody(body).blocks);
  return out;
}

/**
 * The container prefix of a line whose text, as its container sees it,
 * starts at column `col`: the characters before that column, and a tab the
 * prefix only partly used as the spaces it used (`>\t:::` read at column 2
 * gives `> `), since the text keeps the rest of that tab as spaces.
 */
function prefixTo(line: string, col: number): string {
  let c = 0;
  let i = 0;
  while (i < line.length) {
    const next = line[i] === "\t" ? c + 4 - (c % 4) : c + 1;
    if (next > col) break;
    c = next;
    i++;
  }
  return line.slice(0, i) + " ".repeat(col - c);
}

/**
 * Does the disk marker line `abs` (holding `text`) survive in the new body,
 * whose lines as their containers see them are `rel`? It does if its origin
 * maps to a line of the same kind: an opener edited into another opener
 * (`::: note` to `::: tip`) still opens, while a closer replaced by a
 * paragraph is paired with it but is gone.
 */
function survivesIn(lineMap: Map<number, number>, rel: Map<number, SrcLine>) {
  return (line: SrcLine) => {
    const at = lineMap.get(line.abs);
    if (at === undefined) return false;
    const now = rel.get(at) ?? { text: "", abs: at };
    const col = line.col ?? 0;
    const nowCol = now.col ?? 0;
    if (isCloserLine(line.text, col)) return isCloserLine(now.text, nowCol);
    if (isDirectiveOpen(line.text, col)) return isDirectiveOpen(now.text, nowCol) !== null;
    return now.text === line.text;
  };
}

type Survives = (line: SrcLine) => boolean;

/**
 * Collect into `drop` the closers, within one container's blocks and the
 * containers inside them, whose nested directive lost its opening line while
 * some directive around it kept its own. Each container pairs its own markers.
 */
function orphanClosers(blocks: PmdBlock[], survives: Survives, drop: number[]): void {
  const open: SrcLine[] = [];
  blocks.forEach((b, k) => {
    if (b.kind === "quote") orphanClosers(b.children, survives, drop);
    if (b.kind === "list") for (const it of b.items) orphanClosers(it.children, survives, drop);
    if (b.kind !== "leaf") return;
    const line = b.lines[0];
    if (b.marker === "open") open.push(line);
    if (b.marker !== "close") return;
    const opener = open.pop();
    if (!opener || survives(opener) || !survives(line)) return;
    // The closer is what ends an HTML block of type 1 to 5 before it, which a
    // blank line in its place would not: it stays, as the read-back judged it.
    if (endsOpenHtml(blocks[k - 1])) return;
    // Any surviving directive around it, not only the nearest (which this edit
    // may have deleted too), would be closed early by this closer.
    if (open.some((o) => survives(o))) drop.push(line.abs);
  });
}

/** Is this an HTML block of type 1 to 5 that only the block after it ends? */
function endsOpenHtml(b: PmdBlock | undefined): boolean {
  return b?.kind === "leaf" && b.node.type === "html" && htmlCloser(b.node.value) !== undefined;
}

/** A body's blocks as mdast, leaving out the leaf blocks starting at `gone` lines. */
function nodesWithout(blocks: PmdBlock[], gone: Set<number>): RootContent[] {
  const out: RootContent[] = [];
  for (const b of blocks) {
    if (b.kind === "leaf") {
      if (!gone.has(b.lines[0].abs)) out.push(b.node);
    } else if (b.kind === "quote") {
      out.push({ ...b.node, children: nodesWithout(b.children, gone) } as RootContent);
    } else {
      const children = b.items.map((it) => ({
        ...it.node,
        children: nodesWithout(it.children, gone),
      }));
      out.push({ ...b.node, children } as RootContent);
    }
  }
  return out;
}

/**
 * Remove the closer of a nested directive whose opening line this edit
 * deleted, at the top level and inside quotes and list items alike. Left in
 * place it would close the directive around it early, moving what follows out
 * of that directive; removed, the deleted directive's content stays where it
 * was, inside the outer one. A closer of such a directive at the top of its
 * container closes nothing and stays as written.
 */
function dropOrphanClosers(
  lines: string[],
  diskBody: string,
  lineMap: Map<number, number>,
): Closed {
  const rel = relativeLines(lines.join("\n"));
  const drop: number[] = [];
  orphanClosers(parseBody(diskBody).blocks, survivesIn(lineMap, rel), drop);
  if (drop.length === 0) return { lines, lineMap, count: 0 };
  // Each becomes a blank line in its container (a bare `>` in a quote), which
  // still ends the block before it as the closer did, so no two blocks run
  // together; no line moves.
  const gone = new Set(drop.map((abs) => lineMap.get(abs) as number));
  const out = lines.map((l, k) => {
    if (!gone.has(k + 1)) return l;
    return prefixTo(l, rel.get(k + 1)?.col ?? 0).trimEnd();
  });
  const kept = new Map([...lineMap].filter(([, line]) => !gone.has(line)));
  // A blank line does not end a list, so two lists either side of the closer
  // now read as one: the text is the same, in another block structure. If
  // the text itself would read differently (an indented raw line joining the
  // list item above it), the save is refused rather than written.
  const before = nodesWithout(parseBody(lines.join("\n")).blocks, gone);
  const after = parseBody(out.join("\n")).blocks.map((b) => b.node) as RootContent[];
  if (textSignature(before) !== textSignature(after)) throw new PmdSaveError();
  const reshaped = before.map(keyOf).join("\n") !== after.map(keyOf).join("\n");
  return { lines: out, lineMap: kept, count: drop.length, reshaped };
}

/**
 * Take out the closers this edit left with nothing to close
 * (`stray-closers.ts`). `strays` counts those that had to stay, as the text
 * would read differently without them. One that is not the file's own, left in
 * the editor by an earlier save, is no news and not in `count`.
 */
function dropStrayClosers(from: Closed, diskBody: string): Closed & { strays: number } {
  const body = from.lines.join("\n");
  const strays = strayClosers(body, diskBody, from.lineMap);
  if (strays.length === 0) return { ...from, strays: 0 };
  const rel = relativeLines(body);
  const { lines, movedTo } = withoutStrays(from.lines, strays, (line) =>
    prefixTo(from.lines[line - 1], rel.get(line)?.col ?? 0).trimEnd(),
  );
  const gone = new Set(strays.map((s) => s.line));
  const before = nodesWithout(parseBody(body).blocks, gone);
  const after = parseBody(lines.join("\n")).blocks.map((b) => b.node) as RootContent[];
  if (textSignature(before) !== textSignature(after)) return { ...from, strays: strays.length };
  const lineMap = new Map<number, number>();
  let count = from.count;
  for (const [old, line] of from.lineMap) {
    const at = movedTo(line);
    if (gone.has(line)) count++;
    else if (at !== undefined) lineMap.set(old, at);
  }
  const reshaped = from.reshaped || before.map(keyOf).join("\n") !== after.map(keyOf).join("\n");
  return { lines, lineMap, count, reshaped, strays: 0 };
}

/**
 * Top-level closers this edit deleted while keeping their directive's opening
 * line: the ones to put back. A closer whose whole directive was deleted is
 * not one of them.
 */
function deletedClosers(diskBody: string, lineMap: Map<number, number>, lines: string[]) {
  const survives = survivesIn(lineMap, relativeLines(lines.join("\n")));
  const open: { abs: number; text: string }[] = [];
  const out: { abs: number; text: string }[] = [];
  for (const b of parseBody(diskBody).blocks) {
    if (b.kind !== "leaf") continue;
    const line = b.lines[0];
    if (b.marker === "open") open.push(line);
    if (b.marker !== "close") continue;
    const opener = open.pop();
    if (!survives(line) && opener && survives(opener)) {
      out.push({ abs: line.abs, text: line.text });
    }
  }
  return out.sort((a, b) => a.abs - b.abs);
}

/** Index (0-based) to insert a closer at so it follows the content before line `at`. */
function closerIndex(lines: string[], at: number, blank = /^[ \t]*$/): number {
  let k = at;
  // The reader's blank test: a no-break space alone is a paragraph.
  while (k > 0 && blank.test(lines[k - 1])) k--;
  return k;
}

/**
 * A blank line inside a quote or a list item as its container writes it:
 * `>` prefixes and indentation around nothing. The lines stepped over lie
 * between two siblings of one container, so they are that container's gap.
 */
const NESTED_BLANK = /^[ \t>]*$/;

/** A line to insert before index `at`; inserts are listed in source order. */
interface Insert {
  at: number;
  text: string;
}

function applyInserts(lines: string[], lineMap: Map<number, number>, inserts: Insert[]) {
  const out = [...lines];
  // Insert from the bottom so earlier indexes stay valid; of inserts at one
  // index the last in source order goes in first, so they keep that order.
  const order = inserts
    .map((ins, k) => ({ ins, k }))
    .sort((a, b) => b.ins.at - a.ins.at || b.k - a.k);
  for (const { ins } of order) out.splice(ins.at, 0, ins.text);
  const shifted = new Map<number, number>();
  for (const [abs, line] of lineMap) {
    shifted.set(abs, line + inserts.filter((ins) => ins.at < line).length);
  }
  // Where each inserted line ended up (1-based): sorted, the j-th moved down by j.
  const ats = inserts.map((i) => i.at).sort((a, b) => a - b);
  const inserted = new Set(ats.map((a, j) => a + j + 1));
  return { lines: out, lineMap: shifted, inserted };
}

/** Block keys of a body, leaving out the closers at the given (1-based) lines. */
function keysWithout(body: string, skip: Set<number>): string[] {
  return parseBody(body)
    .blocks.filter((b) => !(b.kind === "leaf" && b.marker === "close" && skip.has(b.lines[0].abs)))
    .map((b) => keyOf(b.node));
}

/**
 * Where the closers with no deleted one to put back go. A closer closes the
 * innermost open directive, so one at the end would close a directive the
 * file already held open, not a new one opened above it: those new ones are
 * closed just before the first carried opener instead, and any others (inside
 * a carried directive) at the end of the body, before its trailing blank lines.
 * An opener above it whose deleted closer goes back there (`restored`, as
 * insert indexes) is already closed.
 */
function bareCloserPlaces(
  lines: string[],
  open: { now: number[]; carried: number[] },
  bare: number,
  restored: number[],
): number[] {
  let first = Number.POSITIVE_INFINITY;
  for (const at of open.carried) if (at < first) first = at;
  const before = closerIndex(lines, Number.isFinite(first) ? first - 1 : lines.length);
  const above =
    open.now.filter((l) => l < first).length - restored.filter((at) => at <= before).length;
  const end = closerIndex(lines, lines.length);
  return Array.from({ length: Math.max(0, bare) }, (_, k) => (k < above ? before : end));
}

/**
 * Put back the top-level directive closers this edit deleted. A deleted
 * closer would otherwise leave its directive open to the end of the body,
 * swallowing everything after it, so it goes back where it was: before the
 * first surviving line that followed it on disk. A directive already open on
 * disk is carried as it is, and one open inside a quote or list item ends with
 * its container, so neither gets a closer.
 */
function closeDirectives(lines: string[], diskBody: string, lineMap: Map<number, number>): Closed {
  // Only a directive open on disk that is still open now offsets one this
  // edit left open: one whose opening line was deleted, or that the edit
  // closed (a pasted `:::`), does not.
  const openNow = openersAtTop(lines.join("\n"));
  const carried = openersAtTop(diskBody)
    .map((l) => lineMap.get(l))
    .filter((at): at is number => at !== undefined && openNow.includes(at));
  const count = Math.max(0, openNow.length - carried.length);
  if (count === 0) return { lines, lineMap, count };
  const deleted = deletedClosers(diskBody, lineMap, lines).slice(0, count);
  // A closer goes back only before a line that starts a top-level block, never
  // inside a list or quote; a closer with no such line goes at the end.
  const topStarts = new Set(parseBody(lines.join("\n")).blocks.map((b) => b.lines[0].abs));
  const kept = [...lineMap.entries()]
    .filter(([, line]) => topStarts.has(line))
    .sort((a, b) => a[0] - b[0]);
  const inserts: Insert[] = deleted.map((d) => {
    const next = kept.find(([abs]) => abs > d.abs);
    return { at: closerIndex(lines, next ? next[1] - 1 : lines.length), text: d.text };
  });
  const restored = inserts.map((ins) => ins.at);
  const bare = count - deleted.length;
  for (const at of bareCloserPlaces(lines, { now: openNow, carried }, bare, restored)) {
    inserts.push({ at, text: ":::" });
  }
  const placed = applyInserts(lines, lineMap, inserts);
  // The closers must not change how anything else reads; if they would, they
  // all go at the end instead, where a directive's content is flattened alike.
  const before = keysWithout(lines.join("\n"), new Set()).join("\n");
  if (keysWithout(placed.lines.join("\n"), placed.inserted).join("\n") === before) {
    return { lines: placed.lines, lineMap: placed.lineMap, count };
  }
  const atEnd = applyInserts(
    lines,
    lineMap,
    inserts.map((ins) => ({ ...ins, at: closerIndex(lines, lines.length) })),
  );
  // Even there a closer can change what reads (one after an unclosed fence
  // is a line of its code): then the save is refused rather than written.
  if (keysWithout(atEnd.lines.join("\n"), atEnd.inserted).join("\n") !== before) {
    throw new PmdSaveError();
  }
  return { lines: atEnd.lines, lineMap: atEnd.lineMap, count };
}

/**
 * Closers inside quotes and list items this edit deleted while their opener
 * survives and now runs to the end of its container: each goes back, laid out
 * in its container, before the first surviving sibling that followed it on disk, so
 * those siblings do not move into the directive. With no such sibling the
 * directive ends with its container as before, and nothing goes back.
 */
function nestedCloserInserts(lines: string[], diskBody: string, lineMap: Map<number, number>) {
  const body = lines.join("\n");
  const rel = relativeLines(body);
  const survives = survivesIn(lineMap, rel);
  const openNow = new Set(
    parseBody(body)
      .issues.filter((i) => i.code === "unclosed-directive")
      .map((i) => i.line),
  );
  const out: Insert[] = [];
  // The closer goes in its container as the new body lays it out: the opener
  // line's prefix (`> `, an item's indent, any marker made spaces), then
  // the closer's own text, since an item renumbered wider indents deeper.
  const prefixOf = (opener: SrcLine) => {
    const at = lineMap.get(opener.abs) as number;
    return prefixTo(lines[at - 1] ?? "", rel.get(at)?.col ?? 0).replace(/[^\s>]/g, " ");
  };
  const restorable = (closer: SrcLine, opener: SrcLine | undefined) => {
    if (!opener || survives(closer) || !survives(opener)) {
      return false;
    }
    const at = lineMap.get(opener.abs);
    return at !== undefined && openNow.has(at);
  };
  const visit = (blocks: PmdBlock[], nested: boolean) => {
    const open: SrcLine[] = [];
    blocks.forEach((b, k) => {
      if (b.kind === "quote") visit(b.children, true);
      if (b.kind === "list") for (const it of b.items) visit(it.children, true);
      if (b.kind !== "leaf") return;
      if (b.marker === "open") open.push(b.lines[0]);
      if (b.marker !== "close") return;
      const opener = open.pop();
      if (!nested || !opener || !restorable(b.lines[0], opener)) return;
      const next = blocks
        .slice(k + 1)
        .map((s) => lineMap.get(s.lines[0].abs))
        .find((l) => l !== undefined);
      if (next !== undefined) {
        const at = closerIndex(lines, next - 1, NESTED_BLANK);
        out.push({ at, text: prefixOf(opener) + b.lines[0].text });
      }
    });
  };
  visit(parseBody(diskBody).blocks, false);
  return out.sort((a, b) => a.at - b.at);
}

/** Leaf blocks at any depth that start on one of `at` and are closer markers. */
function closersAt(blocks: PmdBlock[], at: Set<number>): number {
  let n = 0;
  for (const b of blocks) {
    if (b.kind === "quote") n += closersAt(b.children, at);
    else if (b.kind === "list") for (const it of b.items) n += closersAt(it.children, at);
    else if (b.marker === "close" && at.has(b.lines[0].abs)) n++;
  }
  return n;
}

/**
 * Put back the closers inside quotes and list items this edit deleted
 * (`nestedCloserInserts`). Each must read as a closer where it lands and
 * change nothing else; if one would not, the save is refused.
 */
function closeNestedDirectives(
  lines: string[],
  diskBody: string,
  lineMap: Map<number, number>,
): Closed {
  const inserts = nestedCloserInserts(lines, diskBody, lineMap);
  if (inserts.length === 0) return { lines, lineMap, count: 0 };
  const placed = applyInserts(lines, lineMap, inserts);
  const before = parseBody(lines.join("\n")).blocks.map((b) => b.node) as RootContent[];
  const after = parseBody(placed.lines.join("\n")).blocks;
  const same = textSignature(before) === textSignature(nodesWithout(after, placed.inserted));
  if (!same || closersAt(after, placed.inserted) !== inserts.length) throw new PmdSaveError();
  return { lines: placed.lines, lineMap: placed.lineMap, count: inserts.length };
}

export interface SavedPmd {
  text: string;
  changed: boolean;
  notices: PmdNotice[];
  /** Form answers this save took out or put back, for the next one. Document text. */
  answers: { removed: FormAnswer[]; restored: FormAnswer[] };
}

const NO_ANSWERS: SavedPmd["answers"] = { removed: [], restored: [] };

function openForSave(diskText: string): PmdContainer {
  const parsed = parseContainer(diskText);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const { bom, cr, unterminated } = parsed.conditions;
  if (bom || cr || unterminated)
    throw new PmdFileError({ code: "unsafe-on-disk", conditions: parsed.conditions });
  return parsed.container;
}

/** The ids a body declares more than once. */
function duplicateIds(body: string): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const id of declaredIds(parseBody(body).blocks)) (seen.has(id) ? dup : seen).add(id);
  return dup;
}

/** Remaps the comments section to the new body. */
function remapSection(
  container: PmdContainer,
  saved: SaveBodyResult,
  bodies: { old: string; new: string },
  notices: PmdNotice[],
): PmdContainer {
  const comments = getSection(container, "comments");
  if (!comments) return container;
  const r = remapComments(comments.lines, saved.lineMap, bodies.new, bodies.old);
  if (!r.changed) return container;
  // A reply that lost its `at` stays in its thread and is not counted, so a
  // change made only of those has nothing to report.
  if (Object.values(r.counts).some((n) => n > 0)) {
    notices.push({ kind: "comments-remapped", counts: r.counts });
  }
  return withSection(container, "comments", guardMarkers(r.lines));
}

/** What the written body could not keep of the edit. */
function lossNotices(saved: SaveBodyResult): PmdNotice[] {
  const out: PmdNotice[] = [];
  if (saved.htmlClosed > 0) out.push({ kind: "html-closed", count: saved.htmlClosed });
  if (saved.report.droppedMarks) out.push({ kind: "marks-dropped" });
  return out;
}

function splitBody(body: string): string[] {
  const lines = body === "" ? [] : body.split("\n");
  // The writer escapes a `%PMD:` line start in text and code. One left in raw
  // text (a raw block or run) cannot be escaped without changing that text,
  // which the read-back has already judged, so the save is refused.
  if (reservedLineAt(lines) >= 0) throw new PmdSaveError();
  return lines;
}

/** The form section fitted to the new body (`form-answers.ts`), and what to say of it. */
function answersFor(
  container: PmdContainer,
  bodies: { old: string; new: string },
  kept: readonly FormAnswer[] | undefined,
  notices: PmdNotice[],
) {
  const { container: next, removed, restored } = saveAnswers(container, bodies, kept);
  if (removed.length > 0) notices.push({ kind: "answers-removed", count: removed.length });
  if (restored.length > 0) notices.push({ kind: "answers-restored", count: restored.length });
  return { container: next, answers: { removed, restored } };
}

/**
 * A save whose body is the file's own, to the byte. All there can be to write
 * is a kept answer the file lacks: its version was restored, and the file has
 * had the field without the answer since.
 */
function sameBody(
  disk: { text: string; container: PmdContainer; body: string },
  kept: readonly FormAnswer[] | undefined,
  notices: PmdNotice[],
): SavedPmd {
  const unchanged = { text: disk.text, changed: false, notices, answers: NO_ANSWERS };
  if (!kept?.length) return unchanged;
  const bodies = { old: disk.body, new: disk.body };
  const fitted = answersFor(disk.container, bodies, kept, notices);
  if (fitted.answers.restored.length === 0) return unchanged;
  const current = withoutStale(fitted.container);
  pushAll(notices, current.notices);
  const text = serializeContainer(current.container);
  if (!sameSections(text, current.container)) throw new PmdSaveError();
  return { text, changed: true, notices, answers: fitted.answers };
}

/**
 * `merge` is `saveBody` (`locate.ts`) for a save the user is waiting on, which
 * also finds the place a refusal is about. That can take seconds, so the live
 * pages view, which has no use for it, leaves it out. `kept` are form answers
 * earlier saves took out, or of a restored version, to go back with their fields.
 */
export function savePmd(
  diskText: string,
  edited: Root,
  merge: typeof mergeBody = mergeBody,
  kept?: readonly FormAnswer[],
): SavedPmd {
  let container = openForSave(diskText);
  const notices: PmdNotice[] = [];

  const diskBody = bodyText(container);
  const saved = merge(diskBody, edited);
  if (!saved.changed) {
    // Nothing to write, but a mark the user added that PMD cannot hold is
    // still lost (the file never gets it), so they are told, as they are of
    // a table closer put back.
    if (saved.rawClosed > 0) notices.push({ kind: "directive-closed", count: saved.rawClosed });
    pushAll(notices, lossNotices(saved));
    return sameBody({ text: diskText, container, body: diskBody }, kept, notices);
  }
  const unwrapped = dropStrayClosers(
    dropOrphanClosers(splitBody(saved.body), diskBody, saved.lineMap),
    diskBody,
  );
  if (unwrapped.count > 0) notices.push({ kind: "directive-unwrapped", count: unwrapped.count });
  if (unwrapped.strays > 0) notices.push({ kind: "stray-closer", count: unwrapped.strays });
  const top = closeDirectives(unwrapped.lines, diskBody, unwrapped.lineMap);
  const closed = closeNestedDirectives(top.lines, diskBody, top.lineMap);
  const closedCount = saved.rawClosed + top.count + closed.count;
  if (closedCount > 0) notices.push({ kind: "directive-closed", count: closedCount });
  // Putting a closer back can undo the whole edit: then nothing is written.
  // The closer notice stays: the editor still lacks the closer the file kept,
  // and it is the only word on why that deletion did not reach the file.
  const bodies = { old: diskBody, new: closed.lines.join("\n") };
  if (bodies.new === diskBody) {
    pushAll(notices, lossNotices(saved));
    return sameBody({ text: diskText, container, body: diskBody }, kept, notices);
  }
  pushAll(notices, lossNotices(saved));
  if (saved.reshaped || unwrapped.reshaped) notices.push({ kind: "reshaped" });
  // Not refused: the user made the copy. Reported only for ids this save duplicated.
  const onDisk = duplicateIds(diskBody);
  const added = [...duplicateIds(bodies.new)].filter((id) => !onDisk.has(id));
  if (added.length > 0) notices.push({ kind: "duplicate-ids", count: added.length });
  container = withSection(container, "body", closed.lines);

  container = remapSection(container, { ...saved, lineMap: closed.lineMap }, bodies, notices);

  const fitted = answersFor(container, bodies, kept, notices);
  const current = withoutStale(fitted.container);
  container = current.container;
  pushAll(notices, current.notices);

  const text = serializeContainer(container);
  // The closer passes, the comment remap and the serializer all ran after
  // the body was verified, so the exact text is checked again. Among other
  // things this refuses a carriage return that slipped past normalization,
  // which would make the file one Tandem refuses to overwrite.
  verifyWritten(text, {
    container,
    diskBody,
    lineMap: closed.lineMap,
    verified: saved.verified,
    reads: saved.reads,
    reshaped: saved.reshaped || unwrapped.reshaped === true,
  });
  return { text, changed: text !== diskText, notices, answers: fitted.answers };
}
