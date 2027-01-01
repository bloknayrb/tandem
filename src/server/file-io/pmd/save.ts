/**
 * Source-preserving save of a PMD body.
 *
 * `saveBody(diskBody, edited)` re-reads the body as it is on disk, finds which
 * of its blocks the edited document still holds unchanged, writes those from
 * their original bytes and only the rest through the writer. It keeps no state
 * between saves, so reloads, restarts and the Hocuspocus document swap need
 * nothing from it.
 *
 * Matching is by canonical equality (`canon.ts`) with a bounded diff, recursing
 * into lists and quotes so an edit inside one item leaves its siblings' bytes
 * alone. The output is then read back and must equal the edited document;
 * otherwise the save escalates (blank lines everywhere, then a full rewrite), and at
 * last refuses rather than write a file that reads differently from the editor.
 *
 * It also returns a line map, old body line → new body line, for the comments
 * section's `at=` attributes.
 */
import type { BlockContent, List, ListItem, Root, RootContent } from "mdast";
import { dropColumns, isBlankText, leadingSpace } from "../../../shared/pmd/columns.js";
import { htmlBlockStart, htmlCloser } from "../../../shared/pmd/html.js";
import { sameRefs } from "../../../shared/pmd/refs.js";
import {
  isCloserLine,
  isDirectiveOpen,
  type ListBlock,
  type PmdBlock,
  type PmdItem,
  parseBody,
  type SrcLine,
  treeRefs,
} from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import {
  type DiskReads,
  diskReads,
  rawSources,
  savedReads,
  typedDefinitions,
  usesRemovedDefinition,
} from "./disk-runs.js";
import { PmdSaveError } from "./save-error.js";

export { PmdSaveError };

import { canonicalizeDisk, dropsInWrittenBlock, normalizeForPmd, readBack } from "./normalize.js";
import { fromOlderForms } from "./older-forms.js";
import { type Entry, type Mode, pairSiblings } from "./pair.js";
import { pushAll } from "./push-all.js";
import {
  countsUp,
  type ListAt,
  markerEnd,
  markerOf,
  untabbed,
  widthAfter,
} from "./save-markers.js";
import { textSignature } from "./signature.js";
import { withoutTypedControls } from "./typed-controls.js";
import {
  newReport,
  quoteLines,
  rereadsOnMarker,
  type WriteReport,
  writeBlock,
  writeItemBlocks,
} from "./write.js";
import { guardUnderDefinitions } from "./write-definitions.js";
import { boxSpelling, itemLines, textOnBoxLine } from "./write-items.js";
import { withDiskSeparator } from "./write-tables.js";

export interface OutLine {
  text: string;
  /** The body line this one was copied from, or null for written text. */
  abs: number | null;
  /**
   * First line of a block the pairing left without an origin (`noOrigin`):
   * a container around it does not stamp its own origin there either.
   */
  stray?: boolean;
}

export interface SaveBodyResult {
  body: string;
  /** Old body line → new body line, for every line copied unchanged. */
  lineMap: Map<number, number>;
  changed: boolean;
  report: WriteReport;
  /**
   * The file holds the edit's text in a block structure PMD reads differently
   * (e.g. two adjacent lists read as one); the editor should reload it.
   */
  reshaped: boolean;
  /** `table` directives (raw blocks) whose deleted closer was put back. */
  rawClosed: number;
  /** HTML blocks given their end marker so the block after them stays its own. */
  htmlClosed: number;
  /** The edit as verified: the canonical nodes the body read back as. */
  verified: RootContent[];
  /** What the disk body read as, for reading the file text back. */
  reads: DiskReads;
}

interface Ctx {
  mode: Mode;
  report: WriteReport;
}

function written(lines: string[]): OutLine[] {
  return lines.map((text) => ({ text, abs: null }));
}

function copied(block: { lines: { text: string; abs: number }[] }): OutLine[] {
  return block.lines.map((l) => ({ text: l.text, abs: l.abs }));
}

/** True when an entry is copied, or rewritten as the same kind of block. */
function sameKind(e: Entry): boolean {
  return e.matched || e.diskCanon?.type === e.node.type;
}

/** The disk gap before `cur`, if both it and `prev` keep their disk kind and order. */
function keepsDiskGap(prev: Entry, cur: Entry): number | undefined {
  if (!cur.disk || prev.diskIndex === undefined || cur.diskIndex !== prev.diskIndex + 1) {
    return undefined;
  }
  return sameKind(prev) && sameKind(cur) ? cur.disk.gap : undefined;
}

/**
 * Blank lines to write before `cur`, given the entry before it. `defaultGap`
 * is 0 between the items and blocks of a tight list: there the fallback modes
 * must not add blank lines, which would make the list loose.
 */
function gapBefore(prev: Entry | undefined, cur: Entry, ctx: Ctx, defaultGap: number): number {
  if (!prev) return cur.disk && cur.diskIndex === 0 ? cur.disk.gap : 0;
  if (ctx.mode === "preserve") {
    // A disk gap (even 0) is kept only between blocks whose kind is unchanged:
    // a heading turned paragraph next to a gap-0 line would merge with it.
    const diskGap = keepsDiskGap(prev, cur);
    return diskGap ?? Math.max(cur.disk?.gap ?? defaultGap, defaultGap);
  }
  if (defaultGap === 0) return 0;
  return Math.max(cur.disk?.gap ?? 1, 1);
}

/**
 * One entry's lines. A disk list or quote is recursed into only when its
 * canonical form is still that kind: canonicalize's per-block stand-in is not,
 * and that block is written afresh.
 */
function emitEntry(e: Entry, ctx: Ctx, listAvoid?: string): OutLine[] {
  if (e.matched && e.disk) {
    return copied(e.disk);
  }
  if (e.disk?.kind === "list" && e.node.type === "list" && e.diskCanon?.type === "list") {
    return keepOrigin(emitList(e.disk, e.diskCanon as List, e.node, ctx, listAvoid), e.disk);
  }
  if (
    e.disk?.kind === "quote" &&
    e.node.type === "blockquote" &&
    e.diskCanon?.type === "blockquote"
  ) {
    const inner = emitSiblings(
      e.disk.children,
      (e.diskCanon as { children: RootContent[] }).children,
      e.node.children,
      ctx,
      1,
    );
    // The origin goes on the inner lines before the kept blank `>` tail,
    // whose own disk lines would otherwise read as one already present.
    const lines = [...keepOrigin(inner, e.disk), ...quoteTail(e.disk, ctx)];
    return keepOrigin(quoteOut(lines, e.disk), e.disk);
  }
  const fresh = writeBlock(e.node as BlockContent, ctx.report, listAvoid);
  return keepOrigin(written(withDiskSeparator(fresh, e, ctx.mode)), e.disk, e.noOrigin);
}

/** The bullet or delimiter a line's list marker uses, or "". */
function markerChar(line: string | undefined): string {
  const m = /^ {0,3}(?:([-+*])|\d{1,9}([.)]))/.exec(line ?? "");
  return m ? (m[1] ?? m[2]) : "";
}

function sameListKind(a: RootContent | undefined, b: RootContent): boolean {
  return a?.type === "list" && b.type === "list" && a.ordered === b.ordered;
}

/**
 * The bullets or delimiters of the lists of `node`'s kind just before it (as
 * written) and just after it (as on disk, where it is copied): a list
 * written between them must use another, or it reads as one with them.
 */
function listAvoid(
  prev: { lines: OutLine[]; node: Entry["node"] } | undefined,
  entries: Entry[],
  k: number,
): string | undefined {
  const node = entries[k].node;
  if (node.type !== "list") return undefined;
  // The block written last, which an entry that wrote nothing does not change.
  const before = sameListKind(prev?.node, node) ? markerChar(prev?.lines[0]?.text) : "";
  const next = entries[k + 1];
  const after = next && sameListKind(next.node, node) ? markerChar(next.disk?.lines[0]?.text) : "";
  return before + after || undefined;
}

/**
 * A block written wholly afresh in place of a disk block (or item) keeps that
 * block's first line as its origin, so a comment on it follows it. Output that
 * already carries an origin anywhere is left alone: that line is where the
 * comment goes.
 */
function keepOrigin(
  lines: OutLine[],
  disk: { lines: { abs: number }[] } | undefined,
  noOrigin = false,
): OutLine[] {
  if (lines.length === 0 || lines.some((l) => l.abs !== null) || lines[0].stray) return lines;
  // A block paired by kind alone with unrelated text takes no origin, and
  // marks its first line so the containers around it take none there either.
  if (noOrigin) return [{ ...lines[0], stray: true }, ...lines.slice(1)];
  if (!disk) return lines;
  return [{ ...lines[0], abs: disk.lines[0].abs }, ...lines.slice(1)];
}

/**
 * The blank `>` lines a disk quote holds after its last block, which no child
 * block carries: kept (with their disk lines) so an edit inside the quote
 * leaves them, except in rewrite mode, which writes every block afresh.
 */
function quoteTail(disk: PmdBlock, ctx: Ctx): OutLine[] {
  if (disk.kind !== "quote" || ctx.mode === "rewrite" || disk.children.length === 0) return [];
  const last = disk.children[disk.children.length - 1].lines;
  const end = last[last.length - 1].abs;
  return disk.lines.filter((l) => l.abs > end).map((l) => ({ text: "", abs: l.abs }));
}

/**
 * Prefix a quote's inner lines with `>`. A line copied from disk keeps its
 * own prefix as written (`>text`, `> ` with a trailing space), so an edit to
 * one block of a quote leaves its other lines byte for byte.
 */
function quoteOut(inner: OutLine[], disk: PmdBlock): OutLine[] {
  // A quote left with nothing in it is a lone `>`, as `writeQuote` writes one.
  if (inner.length === 0) return [{ text: ">", abs: null }];
  const texts = quoteLines(inner.map((l) => l.text));
  const original = new Map(disk.lines.map((l) => [l.abs, l]));
  return inner.map((l, k) => {
    const was = l.abs === null ? undefined : original.get(l.abs);
    // A blank line kept from disk keeps any spaces or tabs after its `>`.
    const at = was === undefined ? -1 : quoteMarkerAt(was);
    const blank = l.text === "" && at >= 0 && isBlankText((was as SrcLine).text.slice(at + 1));
    const same = blank || (was !== undefined && quotedText(was) === l.text);
    return { ...l, text: same ? (was as SrcLine).text : texts[k] };
  });
}

/**
 * A quote line from disk as the reader sees what is inside it: without up to
 * three columns of space, `>` and one column of space after it (a tab partly
 * used there leaves the rest as spaces). A line with no `>` there is a lazy
 * line, its own text.
 */
function quotedText(line: SrcLine): string {
  const at = quoteMarkerAt(line);
  if (at < 0) return line.text;
  const col = (line.col ?? 0) + leadingSpace(line.text, line.col ?? 0).cols + 1;
  return dropColumns(line.text.slice(at + 1), col, 1);
}

/** Where a line's `>` is, after up to three columns of space; -1 if none. */
function quoteMarkerAt(line: SrcLine): number {
  const lead = leadingSpace(line.text, line.col ?? 0);
  return lead.cols <= 3 && line.text[lead.chars] === ">" ? lead.chars : -1;
}

/** The fence a copied code block never closed on disk, if it has one. */
function openFence(e: Entry): string | undefined {
  if (!e.matched || e.disk?.kind !== "leaf" || e.disk.node.type !== "code") return undefined;
  // The reader's own verdict: a closer may be longer, indented or followed
  // by spaces, and a fence may be tildes or indented.
  const { fence, closed } = e.disk;
  return fence === undefined || closed ? undefined : fence;
}

function emitSiblings(
  disk: PmdBlock[],
  diskCanon: RootContent[],
  newNodes: RootContent[],
  ctx: Ctx,
  defaultGap: number,
): OutLine[] {
  const entries = pairSiblings({ disk, diskCanon, newNodes }, ctx.mode);
  const out: OutLine[] = [];
  let last: { lines: OutLine[]; node: Entry["node"] } | undefined;
  entries.forEach((e, k) => {
    const lines = emitEntry(e, ctx, listAvoid(last, entries, k));
    if (lines.length === 0) return;
    const before = last;
    last = { lines, node: e.node };
    // A code block copied with its fence unclosed (it ran to the end of its
    // container on disk) gets its closing fence once something follows it.
    const fence = k < entries.length - 1 ? openFence(e) : undefined;
    if (fence !== undefined) lines.push({ text: fence, abs: null });
    const gap =
      out.length === 0
        ? k === 0
          ? gapBefore(undefined, e, ctx, 0)
          : 0
        : gapBefore(entries[k - 1], e, ctx, defaultGap);
    pushAll(out, gapLines(entries[k - 1], e, gap, ctx));
    // A paragraph written, kept under definitions written anew, or newly next to them.
    const prev = entries[k - 1];
    const guard =
      !e.matched || prev?.matched === false || !prev || keepsDiskGap(prev, e) === undefined;
    if (gap === 0 && guard && (e.node.type === "paragraph" || e.node.type === "heading")) {
      const rest = lines.slice(1).map((l) => l.text);
      lines[0] = { ...lines[0], text: guardUnderDefinitions(lines[0].text, before?.node, rest) };
    }
    pushAll(out, lines);
  });
  return out;
}

/**
 * The blank lines before `cur`. Where the disk gap before it is kept, each
 * carries its disk line, so a quote keeps its `> ` and the body keeps a line
 * of spaces or tabs as written (`emitBody`); any other gap line is new.
 * Rewrite mode carries none: there an origin marks a block's first line only.
 */
function gapLines(prev: Entry | undefined, cur: Entry, gap: number, ctx: Ctx): OutLine[] {
  const kept = prev
    ? keepsDiskGap(prev, cur) === gap
    : cur.diskIndex === 0 && cur.disk?.gap === gap && sameKind(cur);
  const start = kept && cur.disk && ctx.mode !== "rewrite" ? cur.disk.lines[0].abs - gap : null;
  const out: OutLine[] = [];
  for (let g = 0; g < gap; g++) out.push({ text: "", abs: start === null ? null : start + g });
  return out;
}

// -- Lists -------------------------------------------------------------------

/**
 * Re-lay an item's content under a (possibly new) marker, indented to
 * `width` columns: the disk item's content column when its marker is kept
 * (a `-` alone on its line, or `-` and a tab, sets a column the marker's
 * length does not give), else the fresh marker's length.
 */
function layItem(
  marker: string,
  items: OutLine[],
  width = marker.length,
  disk?: PmdItem,
  boxed = false,
): OutLine[] {
  // A marker alone on its line (`-`, `1.`) keeps its content on the next one:
  // `-foo` would be a paragraph.
  const bare = !/[ \t]$/.test(marker) && items.length > 0 && items[0].text !== "";
  const content = bare ? [{ text: "", abs: null }, ...items] : items;
  const texts = itemLines(
    marker,
    content.map((l) => l.text),
    width,
    boxed,
  );
  if (content.length === 0) return [{ text: texts[0], abs: null }];
  // A first line that would make the marker line a rule (`- ---`) goes on
  // the line after a marker of its own: one line more than the content.
  const lead = texts.length - content.length;
  const head = lead === 1 ? [{ text: texts[0], abs: null }] : [];
  const lazy = lazyLines(disk);
  return [
    ...head,
    ...content.map((l, k) => {
      // A lazy line kept as it was stays lazy: indented under the marker it
      // would join the item's text, where `===` underlines a heading.
      const was = l.abs === null ? undefined : lazy.get(l.abs);
      return { ...l, text: was !== undefined && was === l.text ? was : texts[k + lead] };
    }),
  ];
}

/** The disk item's lazy lines (continuation text not indented to its content), by line. */
function lazyLines(disk: PmdItem | undefined): Map<number, string> {
  const out = new Map<number, string>();
  if (!disk) return out;
  disk.lines.forEach((l, k) => {
    if (k === 0 || isBlankText(l.text)) return;
    if (leadingSpace(l.text, l.col ?? 0).cols < disk.contentCol) out.set(l.abs, l.text);
  });
  return out;
}

/** An item's lines as its content sees them, partial tabs resolved. */
function itemContentCopy(it: PmdItem): OutLine[] {
  return it.content.map((l) => ({ text: l.text, abs: l.abs }));
}

function emitItem(e: ItemEntry, list: List, index: number, ctx: Ctx, at: ListAt): OutLine[] {
  const { marker, width } = markerOf(e, list, index, at);
  if (e.matched && e.disk) {
    // Matched, the item has the disk's box too, and its content lines hold it.
    if (marker === e.disk.marker) return copied(e.disk);
    // A renumbered marker keeps a box alone on its line one column after it.
    const w = e.disk.box?.alone ? markerEnd(marker, e.disk) + 1 : width;
    return layItem(marker, itemContentCopy(e.disk), w, e.disk);
  }
  const lay = (content: OutLine[], disk?: PmdItem) =>
    layBoxed(marker, content, width, e.node, disk, e.disk) ?? layItem(marker, content, width, disk);
  if (e.disk && e.diskCanon && e.disk.children.length === e.diskCanon.children.length) {
    const content = emitSiblings(
      e.disk.children,
      e.diskCanon.children,
      e.node.children,
      ctx,
      e.node.spread ? 1 : 0,
    );
    if (!lostBoxRereads(e, content)) return keepOrigin(lay(content, e.disk), e.disk, e.noOrigin);
  }
  const fresh = written(writeItemBlocks(e.node, ctx.report));
  return keepOrigin(lay(fresh), e.disk, e.noOrigin);
}

/**
 * Did the item lose its disk box, with its first line kept, which on the
 * marker's line would read as something else? After a box any text is a
 * paragraph (SPEC 3.1, Boxes): `- [ ] # a`'s text is no heading, nor
 * `- [ ] [x] a`'s a box. The item is then written afresh.
 */
function lostBoxRereads(e: ItemEntry, content: OutLine[]): boolean {
  if (!e.disk?.box || e.node.checked != null || content.length === 0) return false;
  return content[0].abs !== null && rereadsOnMarker(content[0].text);
}

/**
 * An item with a box (SPEC 3.1, Boxes), or null for one with none: the box
 * after the marker, and the content under it, indented by the marker's width
 * alone. A first paragraph goes on the box's line; any other first block, or
 * none, below a box alone on its line (one alone on disk, with content under
 * it, stays so). The box keeps the disk's spelling while it is ticked alike.
 */
function layBoxed(
  marker: string,
  content: OutLine[],
  width: number,
  node: ListItem,
  disk?: PmdItem,
  boxed: PmdItem | undefined = disk,
): OutLine[] | null {
  if (node.checked == null) return null;
  // `boxed` is the disk item whose box this one had, even when its content
  // is written afresh (`disk` absent).
  const was = boxed?.box;
  const box = boxSpelling(node.checked, was);
  // A marker kept alone on its line (`-`, then the text below) needs its
  // space back before a box, or `-[ ]` would be a paragraph.
  const spaced = /[ \t]$/.test(marker) ? marker : `${marker} `;
  if (!boxAlone(node, content, boxed)) {
    // A box that stood alone set the content one column after the marker;
    // inline, the content column is the marker's as written, spaces and all,
    // counted by length, so with no tab in them.
    if (was?.alone)
      return layInlineBox(
        untabbed(spaced),
        box,
        content,
        widthAfter(untabbed(spaced), boxed),
        disk,
      );
    const w = spaced !== marker ? spaced.length : width;
    return layInlineBox(spaced, box, content, w, disk);
  }
  const keptLine = was?.alone ? (disk?.lines[0]?.abs ?? null) : null;
  const under = markerEnd(marker, boxed) + 1;
  return layUnderBox(marker, (spaced + box).trimEnd(), keptLine, content, under, disk);
}

/** A box alone on its line (`keptLine`, the disk's), the content under it indented by `width`. */
function layUnderBox(
  marker: string,
  text: string,
  keptLine: number | null,
  content: OutLine[],
  width: number,
  disk?: PmdItem,
): OutLine[] {
  // Content the disk began on the box's own line holds that line already, empty.
  const holdsLine = keptLine !== null && content[0]?.abs === keptLine;
  const items = holdsLine ? content : [{ text: "", abs: null }, ...content];
  return [{ text, abs: keptLine }, ...layItem(marker, items, width, disk, true).slice(1)];
}

/** A box and the item's first paragraph on the marker's line, the rest indented by `width`. */
function layInlineBox(
  marker: string,
  box: string,
  content: OutLine[],
  width: number,
  disk?: PmdItem,
): OutLine[] {
  const inline = /[ \t]$/.test(box) ? box : `${box} `;
  // The paragraph goes on the box's line, not below a bare marker's.
  const lead = content.findIndex((l) => l.text !== "");
  return layItem(marker + inline, lead > 0 ? content.slice(lead) : content, width, disk, true);
}

/** Does a boxed item's box stand alone on its line (no first paragraph, or alone on disk over content)? */
function boxAlone(node: ListItem, content: OutLine[], disk?: PmdItem): boolean {
  if (!textOnBoxLine(node)) return true;
  // Under the box a tag could start a block; on the box's line it cannot.
  const first = content.find((l) => l.text !== "")?.text ?? "";
  if (htmlBlockStart(first, false) !== 0) return false;
  return disk?.box?.alone === true && disk.children.length > 0;
}

interface ItemEntry {
  node: ListItem;
  disk?: PmdItem;
  diskCanon?: ListItem;
  diskIndex?: number;
  matched: boolean;
  noOrigin?: boolean;
}

function emitList(
  disk: ListBlock,
  diskCanon: List,
  list: List,
  ctx: Ctx,
  avoid?: string,
): OutLine[] {
  if (disk.items.length !== diskCanon.children.length) {
    return written(writeBlock(list, ctx.report, avoid));
  }
  // Items pair through the same sibling machinery, viewing each item as a block.
  const asBlocks = disk.items.map((it) => ({
    ...it,
    kind: "leaf" as const,
    node: it.node as never,
  }));
  const entries = pairSiblings(
    {
      disk: asBlocks as PmdBlock[],
      diskCanon: diskCanon.children as never,
      newNodes: list.children as never,
    },
    ctx.mode,
  );
  const counting = countsUp(disk);
  const out: OutLine[] = [];
  entries.forEach((e, k) => {
    const item: ItemEntry = {
      node: e.node as unknown as ListItem,
      disk: e.diskIndex !== undefined ? disk.items[e.diskIndex] : undefined,
      diskCanon: e.diskCanon as unknown as ListItem,
      diskIndex: e.diskIndex,
      matched: e.matched,
      noOrigin: e.noOrigin,
    };
    if (k > 0) {
      const gap = gapBefore(entries[k - 1], e, ctx, list.spread ? 1 : 0);
      pushAll(out, gapLines(entries[k - 1], e, gap, ctx));
    }
    const near = nearestDisk(entries, k);
    const nearItem = near === undefined ? undefined : disk.items[near];
    pushAll(out, emitItem(item, list, k, ctx, { counting, disk, avoid, near: nearItem }));
  });
  return out;
}

/** The disk index of the entry nearest before `k` that has one, else nearest after. */
function nearestDisk(entries: Entry[], k: number): number | undefined {
  for (let j = k - 1; j >= 0; j--)
    if (entries[j].diskIndex !== undefined) return entries[j].diskIndex;
  for (let j = k + 1; j < entries.length; j++) {
    if (entries[j].diskIndex !== undefined) return entries[j].diskIndex;
  }
  return undefined;
}

// -- Top level ---------------------------------------------------------------

/**
 * Blank lines to carry after the last block. A body ends without a newline of
 * its own (the next marker follows), so the split's last element is its final
 * line. A body of blank lines alone keeps them all while it stays empty.
 * Blank lines the last block holds (an unclosed fence runs to the end of the
 * body, blank lines and all) are written with it, so they are not counted.
 */
function trailingBlankLines(body: string, diskBlocks: PmdBlock[], hasBlocks: boolean): number {
  const lines = body.split("\n");
  let n = 0;
  for (let k = lines.length - 1; k >= 0 && /^[ \t]*$/.test(lines[k]); k--) n++;
  if (n === lines.length) return hasBlocks ? 0 : n;
  const last = diskBlocks[diskBlocks.length - 1];
  const end = last ? last.lines[last.lines.length - 1].abs : 0;
  return Math.min(n, lines.length - end);
}

/** One save attempt in one mode, before the read-back check (exported for tests). */
export function emitBody(diskBody: string, editedCanon: RootContent[], mode: Mode) {
  // Disk blocks read under the edited definitions, as copies are read back.
  const refs = treeRefs(editedCanon);
  const disk = parseBody(diskBody, { refs });
  const diskCanon = canonicalizeDisk(disk);
  const diskLines = diskBody.split("\n");
  const ctx: Ctx = { mode, report: newReport(refs) };
  const lines = emitSiblings(disk.blocks, diskCanon, editedCanon, ctx, 1).map((l) =>
    // A kept blank line (in the body or a list item) holding spaces or tabs
    // on disk is written as it was.
    l.text === "" && l.abs !== null && /^[ \t]+$/.test(diskLines[l.abs - 1] ?? "")
      ? { ...l, text: diskLines[l.abs - 1] }
      : l,
  );
  const trailing = trailingBlankLines(diskBody, disk.blocks, lines.length > 0);
  // Trailing blank lines are kept as written (spaces and tabs included).
  for (let g = 0; g < trailing; g++) {
    // With their disk line numbers, so a comment naming one keeps its `at`.
    const abs = diskLines.length - trailing + g + 1;
    lines.push({ text: diskLines[abs - 1], abs });
  }
  return { lines, ctx };
}

interface Attempt {
  body: string;
  lines: OutLine[];
  ctx: Ctx;
}

/**
 * The first mode whose output reads back with exactly `target`'s keys and
 * defines exactly the edited tree's link names: written text that reads as a
 * new definition would retarget a reference its keys still match. Both
 * sides go through `treeRefs`, so a raw block read its own way counts alike.
 */
function firstMatching(
  diskBody: string,
  editedCanon: RootContent[],
  target: string[],
  reads: DiskReads,
): Attempt | null {
  const refs = treeRefs(editedCanon);
  for (const mode of ["preserve", "spaced", "rewrite"] as const) {
    const { lines, ctx } = emitBody(diskBody, editedCanon, mode);
    const body = lines.map((l) => l.text).join("\n");
    const back = readBack(body, reads);
    const keys = back.map(keyOf);
    const same = keys.length === target.length && keys.every((k, i) => k === target[i]);
    if (same && sameRefs(treeRefs(back), refs)) return { body, lines, ctx };
  }
  return null;
}

/**
 * When no mode reads back exactly as edited, the writer may still have
 * written the same text in a different block structure PMD reads its own way
 * (two adjacent lists become one, two tight paragraphs in an item join). That
 * is accepted, as `reshaped`, only when the text is the same in the same
 * places; anything else is refused.
 */
function reshapedTarget(diskBody: string, editedCanon: RootContent[], reads: DiskReads) {
  const { lines } = emitBody(diskBody, editedCanon, "rewrite");
  const back = readBack(lines.map((l) => l.text).join("\n"), reads);
  return textSignature(back) === textSignature(editedCanon) ? back.map(keyOf) : null;
}

/**
 * A `table` directive, carried as one raw block, that the user edited until it
 * lost its closer would run to the end of its container on read-back and
 * swallow what follows, so no mode could save it. One the disk does not hold
 * open as written gets its closer back, as a deleted `:::` marker line does.
 */
function closeRawDirectives(edited: Root, diskBody: string): { root: Root; count: number } {
  const disk = rawSources(diskBody);
  let count = 0;
  const fix = (node: RootContent): RootContent => {
    if (node.type === "html") {
      const value = node.value.replace(/\r\n?/g, "\n");
      const issues = parseBody(value).issues;
      const table = isDirectiveOpen(value.split("\n")[0])?.name === "table";
      const open = issues.some((i) => i.line === 1 && i.code === "unclosed-directive");
      if (!table || !open || disk.has(value)) return node;
      count++;
      return { ...node, value: `${value}\n:::` };
    }
    if (
      "children" in node &&
      (node.type === "blockquote" || node.type === "list" || node.type === "listItem")
    ) {
      return { ...node, children: (node.children as RootContent[]).map(fix) } as RootContent;
    }
    return node;
  };
  return { root: { ...edited, children: edited.children.map(fix) }, count };
}

/**
 * An HTML block of type 1 to 5 that never ends (copied from disk, where it ran
 * to the end of its container, or written so) would swallow the sibling after
 * it, so it gets its end marker as a last line, the way a copied code block
 * gets its fence (`openFence`). The marker is added to the edited tree, before
 * the read-back, so the gate judges the text written; the editor keeps the
 * block without it, and is told (`htmlClosed`). It runs on the normalized
 * tree, so an empty paragraph the save drops is not taken for a sibling.
 */
function closeRawHtml(edited: Root, disk: Set<string>): { root: Root; count: number } {
  let count = 0;
  const fixAll = (nodes: RootContent[]): RootContent[] => {
    // Directives the raw blocks before each sibling leave open. A closer ends
    // an HTML block only when it closes a directive holding that block (the
    // reader stops there); a stray one, left by a deleted opener, does not.
    let depth = 0;
    return nodes.map((node, k) => {
      if (node.type === "html") {
        const next = nodes[k + 1];
        const ended = next === undefined || (depth > 0 && closesDirective(next));
        depth = Math.max(0, depth + directiveDepth(node.value));
        const closer = ended ? undefined : htmlCloser(node.value);
        if (closer === undefined) return node;
        const value = `${node.value}\n${closer}`;
        // Counted once: a later save of the same block finds it closed on disk.
        if (!disk.has(value)) count++;
        return { ...node, value };
      }
      if (node.type === "blockquote" || node.type === "list" || node.type === "listItem") {
        return { ...node, children: fixAll(node.children as RootContent[]) } as RootContent;
      }
      return node;
    });
  };
  return { root: { ...edited, children: fixAll(edited.children) }, count };
}

/** Is this sibling a raw directive closer line? */
function closesDirective(node: RootContent): boolean {
  return node.type === "html" && isCloserLine(node.value.split("\n")[0]);
}

/** Directives a raw block opens (+) or closes (-) on balance, line by line. */
function directiveDepth(value: string): number {
  let net = 0;
  for (const line of value.split("\n")) {
    if (isDirectiveOpen(line)) net++;
    else if (isCloserLine(line)) net--;
  }
  return net;
}

/** The edited tree in the form a save compares and writes it in. */
export function normalizedEdit(diskBody: string, editedIn: Root) {
  const before = diskReads(parseBody(diskBody));
  const older = fromOlderForms(editedIn, diskBody);
  const typed = withoutTypedControls(older.root, diskBody);
  const { root: closed, count: rawClosed } = closeRawDirectives(typed, diskBody);
  const edited = typedDefinitions(closed, before);
  const diskRaw = rawSources(diskBody);
  const refs = treeRefs(edited.children);
  const reads = savedReads(diskBody, refs, before);
  const normal = normalizeForPmd(edited, diskRaw, refs, reads);
  const { root: closedRoot, count: htmlClosed } = closeRawHtml(normal.root, diskRaw);
  const resplit = older.resplit || normal.report.reparsed;
  return { before, edited, refs, reads, normal, closedRoot, rawClosed, htmlClosed, resplit };
}

export function mergeBody(diskBody: string, editedIn: Root): SaveBodyResult {
  const was = normalizedEdit(diskBody, editedIn);
  const { before, edited, refs, reads, normal, closedRoot, rawClosed, htmlClosed } = was;
  if (usesRemovedDefinition(normal.root.children, refs, before)) throw new PmdSaveError(true);
  const editedCanon = canonicalize(closedRoot.children);
  let reshaped = false;
  let found = firstMatching(diskBody, editedCanon, editedCanon.map(keyOf), reads);
  if (!found) {
    const target = reshapedTarget(diskBody, editedCanon, reads);
    if (target) found = firstMatching(diskBody, editedCanon, target, reads);
    reshaped = found !== null;
  }
  if (!found) throw new PmdSaveError();
  const { body, lines, ctx } = found;
  const lineMap = new Map<number, number>();
  lines.forEach((l, k) => {
    if (l.abs !== null) lineMap.set(l.abs, k + 1);
  });
  if (normal.report.droppedMarks && dropsInWrittenBlock(edited, diskBody, refs, reads)) {
    ctx.report.droppedMarks = true;
  }
  return {
    body,
    lineMap,
    changed: body !== diskBody,
    report: ctx.report,
    reshaped: reshaped || was.resplit,
    rawClosed,
    htmlClosed,
    verified: editedCanon,
    reads,
  };
}
