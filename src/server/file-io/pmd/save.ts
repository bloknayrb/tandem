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
 * otherwise the save escalates (blank lines everywhere, then a full rewrite)
 * and as a last resort refuses rather than write a file that reads differently
 * from the editor.
 *
 * It also returns a line map, old body line → new body line, for the comments
 * section's `at=` attributes.
 */
import { diffArrays } from "diff";
import type { BlockContent, List, ListItem, Root, RootContent } from "mdast";
import {
  isDirectiveOpen,
  type ListBlock,
  type PmdBlock,
  type PmdItem,
  parseBody,
} from "./blocks.js";
import { canonicalize, keyOf } from "./canon.js";
import { normalizeEach, normalizeForPmd, textSignature } from "./normalize.js";
import {
  itemLines,
  listMarker,
  newReport,
  quoteLines,
  type WriteReport,
  writeBlock,
  writeItemBlocks,
} from "./write.js";

export interface OutLine {
  text: string;
  /** The body line this one was copied from, or null for written text. */
  abs: number | null;
}

export interface SaveBodyResult {
  body: string;
  /** Old body line → new body line, for every line copied unchanged. */
  lineMap: Map<number, number>;
  /** First lines of leaf blocks written from their original bytes. */
  verbatimStarts: Set<number>;
  changed: boolean;
  report: WriteReport;
  /** Task items whose box was kept as `[x] ` / `[ ] ` text. */
  tasksAsText: boolean;
  /**
   * The file holds the edit's text in a block structure PMD reads differently
   * (e.g. two adjacent lists read as one); the editor should reload it.
   */
  reshaped: boolean;
  /** `table` directives (raw blocks) whose deleted closer was put back. */
  rawClosed: number;
}

export class PmdSaveError extends Error {
  constructor() {
    super(
      "The edited document could not be written as Portable Markdown that reads back the same.",
    );
    this.name = "PmdSaveError";
  }
}

/** Edit budget for one sibling diff; past it, only the ends are matched. */
const DIFF_BUDGET = 2000;

type Mode = "preserve" | "spaced" | "rewrite";

interface Ctx {
  mode: Mode;
  report: WriteReport;
  verbatim: Set<number>;
}

interface Entry {
  node: RootContent;
  disk?: PmdBlock;
  diskCanon?: RootContent;
  diskIndex?: number;
  matched: boolean;
}

function written(lines: string[]): OutLine[] {
  return lines.map((text) => ({ text, abs: null }));
}

function copied(block: { lines: { text: string; abs: number }[] }): OutLine[] {
  return block.lines.map((l) => ({ text: l.text, abs: l.abs }));
}

function plainText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { value?: unknown; children?: unknown[] };
  if (typeof n.value === "string") return n.value;
  return Array.isArray(n.children) ? n.children.map(plainText).join(" ") : "";
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i + 1 < s.length; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Dice similarity of two blocks' text, 0..1. */
function similarity(a: RootContent, b: RootContent): number {
  const ta = plainText(a);
  const tb = plainText(b);
  const x = bigrams(ta);
  const y = bigrams(tb);
  let shared = 0;
  let total = 0;
  for (const [g, c] of x) {
    shared += Math.min(c, y.get(g) ?? 0);
    total += c;
  }
  for (const c of y.values()) total += c;
  // Texts under two characters have no bigrams: only equal ones are alike.
  if (total === 0) return ta === tb ? 1 : 0;
  return (2 * shared) / total;
}

/** Most removed × added comparisons one change group may make. */
const PAIR_BUDGET = 400;
const PAIR_MIN_SIMILARITY = 0.5;
/** Removed blocks each added block is compared with once over budget. */
const PAIR_WINDOW = 8;

/**
 * Which removed disk block each added block replaces, if any. A block that
 * replaces one keeps its first line as origin, so comments on it follow it;
 * pairing the wrong two would move comments onto the wrong block, so blocks
 * pair only when of a kind and alike in text (in order), or as a lone
 * one-for-one replacement of a kind or alike, and blocks left unpaired are new
 * or deleted.
 */
function pairChange(removed: number[], added: number[], p: Pairing): (number | undefined)[] {
  // Same type, or paragraph ↔ heading (a paragraph made a heading is still it).
  const textual = (t: string) => (t === "heading" ? "paragraph" : t);
  const sameType = (di: number, ni: number) =>
    textual(p.diskCanon[di].type) === textual(p.newNodes[ni].type);
  // A lone one-for-one replacement is that block when it is the same kind or
  // its text is still alike (a paragraph made a list item); an unrelated block
  // pasted in place of a deleted one is new, so comments on the deleted one
  // do not move onto it.
  if (removed.length === 1 && added.length === 1) {
    const [di, ni] = [removed[0], added[0]];
    const alike =
      sameType(di, ni) || similarity(p.diskCanon[di], p.newNodes[ni]) >= PAIR_MIN_SIMILARITY;
    return [alike ? di : undefined];
  }
  // Past the budget each added block looks only a few removed blocks ahead of
  // the last pair, which still pairs a run of blocks edited in place (a
  // replace-all) one for one, in linear time.
  const window = removed.length * added.length > PAIR_BUDGET ? PAIR_WINDOW : removed.length;
  let from = 0;
  return added.map((ni) => {
    let best: number | undefined;
    let bestScore = PAIR_MIN_SIMILARITY;
    for (let k = from; k < Math.min(removed.length, from + window); k++) {
      if (!sameType(removed[k], ni)) continue;
      const score = similarity(p.diskCanon[removed[k]], p.newNodes[ni]);
      // Strictly greater: a tie goes to the earliest removed block, in order.
      if (score > bestScore || (best === undefined && score === bestScore)) {
        bestScore = score;
        best = k;
      }
    }
    if (best === undefined) return undefined;
    from = best + 1;
    return removed[best];
  });
}

function pushChange(out: Entry[], removed: number[], added: number[], ctxt: Pairing): void {
  const pairs = pairChange(removed, added, ctxt);
  added.forEach((ni, k) => {
    const node = ctxt.newNodes[ni];
    const di = pairs[k];
    out.push(
      di === undefined
        ? { node, matched: false }
        : {
            node,
            disk: ctxt.disk[di],
            diskCanon: ctxt.diskCanon[di],
            diskIndex: di,
            matched: false,
          },
    );
  });
}

interface Pairing {
  disk: PmdBlock[];
  diskCanon: RootContent[];
  newNodes: RootContent[];
}

/** Bounded diff; null when the budget is exceeded. */
function diffKeys(a: string[], b: string[]) {
  return diffArrays(a, b, { maxEditLength: DIFF_BUDGET }) ?? null;
}

/** Fallback when the diff is over budget: match common prefix and suffix. */
function trimEnds(a: string[], b: string[]): { prefix: number; suffix: number } {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  return { prefix, suffix };
}

function matchedEntry(p: Pairing, di: number, ni: number): Entry {
  return {
    node: p.newNodes[ni],
    disk: p.disk[di],
    diskCanon: p.diskCanon[di],
    diskIndex: di,
    matched: true,
  };
}

function entriesFromTrim(p: Pairing, a: string[], b: string[]): Entry[] {
  const { prefix, suffix } = trimEnds(a, b);
  const out: Entry[] = [];
  for (let k = 0; k < prefix; k++) out.push(matchedEntry(p, k, k));
  const removed = Array.from({ length: a.length - prefix - suffix }, (_, k) => prefix + k);
  const added = Array.from({ length: b.length - prefix - suffix }, (_, k) => prefix + k);
  pushChange(out, removed, added, p);
  for (let k = suffix; k > 0; k--) out.push(matchedEntry(p, a.length - k, b.length - k));
  return out;
}

function entriesFromDiff(p: Pairing, changes: NonNullable<ReturnType<typeof diffKeys>>): Entry[] {
  const out: Entry[] = [];
  let di = 0;
  let ni = 0;
  let removed: number[] = [];
  for (const ch of changes) {
    const n = ch.count ?? ch.value.length;
    if (ch.removed) {
      for (let k = 0; k < n; k++) removed.push(di++);
      continue;
    }
    if (ch.added) {
      pushChange(
        out,
        removed,
        Array.from({ length: n }, (_, k) => ni + k),
        p,
      );
      ni += n;
      removed = [];
      continue;
    }
    removed = [];
    for (let k = 0; k < n; k++) out.push(matchedEntry(p, di++, ni++));
  }
  return out;
}

function pairSiblings(p: Pairing, mode: Mode): Entry[] {
  if (p.disk.length !== p.diskCanon.length) {
    return p.newNodes.map((node) => ({ node, matched: false }));
  }
  const a = p.diskCanon.map(keyOf);
  const b = p.newNodes.map(keyOf);
  const changes = diffKeys(a, b);
  const entries = changes ? entriesFromDiff(p, changes) : entriesFromTrim(p, a, b);
  // Rewrite mode writes every block afresh but keeps the pairing, so each
  // block's first line still records where it came from (comment anchors).
  return mode === "rewrite" ? entries.map((e) => ({ ...e, matched: false })) : entries;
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
function emitEntry(e: Entry, ctx: Ctx): OutLine[] {
  if (e.matched && e.disk) {
    if (e.disk.kind === "leaf") ctx.verbatim.add(e.disk.lines[0].abs);
    else markVerbatim(e.disk, ctx);
    return copied(e.disk);
  }
  if (e.disk?.kind === "list" && e.node.type === "list" && e.diskCanon?.type === "list") {
    return keepOrigin(emitList(e.disk, e.diskCanon as List, e.node, ctx), e.disk);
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
  return keepOrigin(written(writeBlock(e.node as BlockContent, ctx.report)), e.disk);
}

/**
 * A block written wholly afresh in place of a disk block (or item) keeps that
 * block's first line as its origin, so a comment on it follows it. Output that
 * already carries an origin anywhere is left alone: that line is where the
 * comment goes.
 */
function keepOrigin(lines: OutLine[], disk: { lines: { abs: number }[] } | undefined): OutLine[] {
  if (!disk || lines.length === 0 || lines.some((l) => l.abs !== null)) return lines;
  return [{ ...lines[0], abs: disk.lines[0].abs }, ...lines.slice(1)];
}

function markVerbatim(b: PmdBlock, ctx: Ctx): void {
  if (b.kind === "leaf") ctx.verbatim.add(b.lines[0].abs);
  if (b.kind === "quote") for (const c of b.children) markVerbatim(c, ctx);
  if (b.kind === "list")
    for (const it of b.items) for (const c of it.children) markVerbatim(c, ctx);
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
  const original = new Map(disk.lines.map((l) => [l.abs, l.text]));
  return inner.map((l, k) => {
    const was = l.abs === null ? undefined : original.get(l.abs);
    // A blank line kept from disk keeps any spaces or tabs after its `>`.
    const blank = l.text === "" && was !== undefined && /^>[ \t]*$/.test(was);
    const same = blank || (was !== undefined && was.slice(1).replace(/^ /, "") === l.text);
    return { text: same ? (was as string) : texts[k], abs: l.abs };
  });
}

/** The fence a copied code block never closed on disk, if it has one. */
function openFence(e: Entry): string | undefined {
  if (!e.matched || e.disk?.kind !== "leaf" || e.disk.node.type !== "code") return undefined;
  const lines = e.disk.lines;
  const fence = /^`+/.exec(lines[0].text)?.[0];
  if (fence === undefined) return undefined;
  return lines.length > 1 && lines[lines.length - 1].text === fence ? undefined : fence;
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
  entries.forEach((e, k) => {
    const lines = emitEntry(e, ctx);
    if (lines.length === 0) return;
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
    out.push(...gapLines(entries[k - 1], e, gap, ctx));
    out.push(...lines);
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

/** Re-lay an item's content under a (possibly new) marker. */
function layItem(marker: string, content: OutLine[]): OutLine[] {
  const texts = itemLines(
    marker,
    content.map((l) => l.text),
  );
  if (content.length === 0) return [{ text: texts[0], abs: null }];
  return content.map((l, k) => ({ text: texts[k], abs: l.abs }));
}

function itemContentCopy(it: PmdItem): OutLine[] {
  const w = it.marker.length;
  return it.lines.map((l) => ({
    text: l.text.slice(w),
    abs: l.abs,
  }));
}

/** The marker to write for an item: its own when still right, else a fresh one. */
function itemMarker(
  disk: PmdItem | undefined,
  list: List,
  index: number,
  counting: boolean,
): string {
  // A new item in a list that did not count up on disk (all `1.`) takes the
  // first item's number, keeping that style.
  if (!disk) return list.ordered && !counting ? listMarker(list, 0) : listMarker(list, index);
  // A kept marker must be the list's kind (`- ` vs a number), or a list
  // switched between bulleted and numbered would be written as two lists.
  if (/^\d/.test(disk.marker) !== (list.ordered === true)) return listMarker(list, index);
  if (!list.ordered) return disk.marker;
  // A list that counted up on disk is renumbered after an insert or delete;
  // one written in another style (all `1.`) keeps its numbers, except the
  // first, which carries the start.
  if (counting || index === 0) return numberLike(disk.marker, listMarker(list, index));
  return disk.marker;
}

/**
 * A fresh number marker written in the disk marker's style: zero-padded to
 * its width when it was (`01. `), so an item whose number is unchanged keeps
 * its marker byte for byte.
 */
function numberLike(diskMarker: string, fresh: string): string {
  const digits = diskMarker.slice(0, -2);
  if (!digits.startsWith("0")) return fresh;
  return `${fresh.slice(0, -2).padStart(digits.length, "0")}. `;
}

/** Did the list on disk number its items start, start + 1, …, or have no numbers? */
function countsUp(disk: ListBlock): boolean {
  // A bulleted list made numbered is numbered afresh.
  if (!disk.node.ordered) return true;
  const nums = disk.items.map((it) => Number.parseInt(it.marker, 10));
  return nums.every((n, k) => n === nums[0] + k);
}

function emitItem(e: ItemEntry, list: List, index: number, ctx: Ctx, counting: boolean): OutLine[] {
  const marker = itemMarker(e.disk, list, index, counting);
  if (e.matched && e.disk) {
    for (const c of e.disk.children) markVerbatim(c, ctx);
    if (marker === e.disk.marker) return copied(e.disk);
    return layItem(marker, itemContentCopy(e.disk));
  }
  if (e.disk && e.diskCanon && e.disk.children.length === e.diskCanon.children.length) {
    const content = emitSiblings(
      e.disk.children,
      e.diskCanon.children,
      e.node.children,
      ctx,
      e.node.spread ? 1 : 0,
    );
    return keepOrigin(layItem(marker, content), e.disk);
  }
  return keepOrigin(layItem(marker, written(writeItemBlocks(e.node, ctx.report))), e.disk);
}

interface ItemEntry {
  node: ListItem;
  disk?: PmdItem;
  diskCanon?: ListItem;
  diskIndex?: number;
  matched: boolean;
}

function emitList(disk: ListBlock, diskCanon: List, list: List, ctx: Ctx): OutLine[] {
  if (disk.items.length !== diskCanon.children.length) return written(writeBlock(list, ctx.report));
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
    };
    if (k > 0) {
      const gap = gapBefore(entries[k - 1], e, ctx, list.spread ? 1 : 0);
      out.push(...gapLines(entries[k - 1], e, gap, ctx));
    }
    out.push(...emitItem(item, list, k, ctx, counting));
  });
  return out;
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
  const disk = parseBody(diskBody);
  const diskCanon = canonicalize(normalizeEach(disk.blocks.map((b) => b.node) as RootContent[]));
  const diskLines = diskBody.split("\n");
  const ctx: Ctx = { mode, report: newReport(), verbatim: new Set() };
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

/** A written body as the next save would see it: read, normalized, canonical. */
function readBack(body: string): RootContent[] {
  const nodes = parseBody(body).blocks.map((b) => b.node) as RootContent[];
  // Read from the written body, so its raw blocks are kept as read.
  return canonicalize(normalizeForPmd({ type: "root", children: nodes }, "all").root.children);
}

function sameKeys(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

interface Attempt {
  body: string;
  lines: OutLine[];
  ctx: Ctx;
}

/** The first mode whose output reads back with exactly `target`'s keys. */
function firstMatching(
  diskBody: string,
  editedCanon: RootContent[],
  target: string[],
): Attempt | null {
  for (const mode of ["preserve", "spaced", "rewrite"] as const) {
    const { lines, ctx } = emitBody(diskBody, editedCanon, mode);
    const body = lines.map((l) => l.text).join("\n");
    if (sameKeys(readBack(body).map(keyOf), target)) return { body, lines, ctx };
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
function reshapedTarget(diskBody: string, editedCanon: RootContent[]): string[] | null {
  const { lines } = emitBody(diskBody, editedCanon, "rewrite");
  const back = readBack(lines.map((l) => l.text).join("\n"));
  return textSignature(back) === textSignature(editedCanon) ? back.map(keyOf) : null;
}

/**
 * Did normalizing drop marks from a top-level block the editor holds other
 * than as read from disk? A disk code span that normalizes to text is read so
 * from disk too and is not the user's loss; a mark PMD cannot hold that the
 * user added (strikethrough on unchanged text) is, even when the bytes written
 * end up the same. Blocks are compared before normalization, as the editor
 * holds them; a block holding an edit is judged whole.
 */
function dropsInWrittenBlock(edited: Root, diskBody: string): boolean {
  const diskNodes = parseBody(diskBody).blocks.map((b) => b.node) as RootContent[];
  const diskKeys = new Set(canonicalize(diskNodes).map(keyOf));
  return edited.children.some((child) => {
    if (!normalizeForPmd({ type: "root", children: [child] }).report.droppedMarks) return false;
    return canonicalize([child]).some((n) => !diskKeys.has(keyOf(n)));
  });
}

/** Raw block sources anywhere in a body, as the reader gives them. */
function rawSources(body: string): Set<string> {
  const out = new Set<string>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "leaf" && b.node.type === "html") out.add(b.node.value);
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(parseBody(body).blocks);
  return out;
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
      const table = isDirectiveOpen(value.split("\n")[0])?.[1] === "table";
      const open = issues.some((i) => i.line === 1 && i.code === "unclosed-directive");
      if (!table || !open || disk.has(value)) {
        return node;
      }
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
  const root = { ...edited, children: edited.children.map(fix) };
  return { root, count };
}

export function saveBody(diskBody: string, editedIn: Root): SaveBodyResult {
  const { root: edited, count: rawClosed } = closeRawDirectives(editedIn, diskBody);
  const normal = normalizeForPmd(edited, rawSources(diskBody));
  const editedCanon = canonicalize(normal.root.children);
  let reshaped = false;
  let found = firstMatching(diskBody, editedCanon, editedCanon.map(keyOf));
  if (!found) {
    const target = reshapedTarget(diskBody, editedCanon);
    if (target) found = firstMatching(diskBody, editedCanon, target);
    reshaped = found !== null;
  }
  if (!found) throw new PmdSaveError();
  const { body, lines, ctx } = found;
  const lineMap = new Map<number, number>();
  lines.forEach((l, k) => {
    if (l.abs !== null) lineMap.set(l.abs, k + 1);
  });
  if (normal.report.droppedMarks && dropsInWrittenBlock(edited, diskBody)) {
    ctx.report.droppedMarks = true;
  }
  return {
    body,
    lineMap,
    verbatimStarts: ctx.verbatim,
    changed: body !== diskBody,
    report: ctx.report,
    tasksAsText: normal.report.tasksAsText,
    reshaped: reshaped || normal.report.reparsed,
    rawClosed,
  };
}
