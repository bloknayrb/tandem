/**
 * Keep a PMD comments section (SPEC 2.4) pointing at the right text after the
 * body is rewritten.
 *
 * A comment names its block by body line (`at=`) and, optionally, a passage of
 * that block (`quote=`, the first place the block's text has those
 * characters). Both go stale when lines move or a passage gains an earlier
 * twin. This rewrites only those two attributes, in place, and leaves every
 * other byte of the section alone (comment text, authors, dates, ids, `re`).
 *
 * Outcomes per comment: unchanged; `at` moved; `quote` dropped (the block was
 * rewritten and the passage is no longer certain to be the first occurrence);
 * made whole-document (its block is gone); or, for a highlight (a leaf comment
 * with no text), removed with its block. What this reports is counts only,
 * never comment text or authors: a save notice can reach Claude.
 */
import { type AttrBlock, attrId, attrValue, parseAttrBlock, rewriteAttrBlock } from "./attrs.js";
import { isDirectiveOpen, type PmdBlock, parseBody } from "./blocks.js";

export interface CommentRemapCounts {
  moved: number;
  quoteDropped: number;
  madeDocumentLevel: number;
  highlightsDropped: number;
  /** Replies to a dropped highlight that kept an `at`, now top-level comments. */
  repliesDetached: number;
  /**
   * Comments whose `at` named no block on disk (past the end, a line between
   * blocks) and lost it: broken before this edit, so not counted as made
   * document-level by it.
   */
  brokenAnchorsCleared: number;
}

export interface CommentRemapResult {
  lines: string[];
  changed: boolean;
  counts: CommentRemapCounts;
}

const COMMENT_LINE = /^(:::|::) comment(?= |$)/;
const CLOSER = /^:{3,}$/;

/**
 * Every line a block (at any depth) starts on, and for every line of a block
 * the start of the innermost block holding it.
 */
function blockStarts(body: string): { starts: Set<number>; owners: Map<number, number> } {
  const starts = new Set<number>();
  const owners = new Map<number, number>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      starts.add(b.lines[0].abs);
      // Children are visited after, so the innermost block wins.
      for (const l of b.lines) owners.set(l.abs, b.lines[0].abs);
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(parseBody(body).blocks);
  return { starts, owners };
}

/** Passage texts of the innermost block starting on each body line. */
function textIndex(body: string): Map<number, string[]> {
  const index = new Map<number, string[]>();
  const visit = (blocks: PmdBlock[]) => {
    for (const b of blocks) {
      if (b.kind === "leaf" && (b.text !== undefined || b.cells !== undefined)) {
        index.set(b.lines[0].abs, b.cells ?? [b.text as string]);
      }
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(parseBody(body).blocks);
  return index;
}

function occurrences(texts: string[], quote: string): number {
  let n = 0;
  for (const t of texts) {
    for (let i = t.indexOf(quote); i !== -1 && n < 2; i = t.indexOf(quote, i + 1)) n++;
  }
  return n;
}

interface LineContext {
  lineMap: Map<number, number>;
  verbatimStarts: Set<number>;
  texts: Map<number, string[]>;
  /** Passage texts of the disk body, by its line numbers. */
  oldTexts: Map<number, string[]>;
  /** Lines a block started on in the disk body. */
  oldStarts: Set<number>;
  /** For each disk body line in a block, the start of the innermost one. */
  oldOwners: Map<number, number>;
  /** Lines a block starts on in the new body, and each line's innermost block. */
  newStarts: Set<number>;
  newOwners: Map<number, number>;
  /** How many lines the disk body has: an `at` past them named no line. */
  oldLineCount: number;
  /** How many lines the new body has. */
  newLineCount: number;
  counts: CommentRemapCounts;
  /** Ids of the highlights this remap removed. */
  droppedIds: Set<string>;
}

/** A top-level comment line's index in the output. */
interface TopLevel {
  k: number;
}

/**
 * A reply (`re=`) to a highlight this remap dropped would name an id that no
 * longer exists, so it loses its `re`: with no `at` it becomes a
 * whole-document comment, and with one a comment on that block, each
 * counted here: a reply is never counted when it loses its `at`, since it
 * stays in its thread.
 */
function orphanReplies(out: string[], topLevel: TopLevel[], ctx: LineContext): void {
  if (ctx.droppedIds.size === 0) return;
  topLevel.forEach(({ k }) => {
    const line = out[k];
    const brace = line.indexOf("{");
    const block = brace === -1 ? null : parseAttrBlock(line, brace);
    const re = block ? attrValue(block, "re") : undefined;
    if (!block || re === undefined || !ctx.droppedIds.has(re)) return;
    out[k] = rewriteAttrBlock(line, block, { re: null });
    // One that still names a block with `at` stays on that block, as a
    // comment of its own.
    if (attrValue(block, "at") === undefined) ctx.counts.madeDocumentLevel++;
    else ctx.counts.repliesDetached++;
  });
}

/**
 * Does the block now at `newAt` read exactly as the one at `at` did? Then the
 * quote's first occurrence is the same passage, even if the block was written
 * afresh (a fallback save mode rewrites every block).
 */
function sameText(ctx: LineContext, at: number, newAt: number): boolean {
  const before = ctx.oldTexts.get(at);
  const after = ctx.texts.get(newAt);
  return (
    before !== undefined &&
    after !== undefined &&
    before.length === after.length &&
    before.every((t, k) => t === after[k])
  );
}

function lineCount(body: string): number {
  return body === "" ? 0 : body.split("\n").length;
}

/** SPEC 2.4: a comment with no content (a leaf) is a highlight when it has a quote. */
function isHighlight(line: string, block: AttrBlock): boolean {
  return line.startsWith(":: ") && attrValue(block, "quote") !== undefined;
}

/**
 * A comment whose line this save deleted: a highlight goes with it, and a
 * comment (a leaf with no quote included) becomes document-level (a reply
 * stays in its parent's thread).
 */

function goneWithLine(line: string, block: AttrBlock, ctx: LineContext): string | null {
  if (isHighlight(line, block)) {
    ctx.counts.highlightsDropped++;
    const id = attrId(block);
    if (id !== undefined) ctx.droppedIds.add(id);
    return null;
  }
  if (attrValue(block, "re") === undefined) ctx.counts.madeDocumentLevel++;
  return rewriteAttrBlock(line, block, { at: null, quote: null });
}

/** An `at` naming a kept line where no block began, moved with it. */
function followLine(
  line: string,
  block: AttrBlock,
  newAt: number,
  at: number,
  ctx: LineContext,
): string {
  if (newAt === at) return line;
  ctx.counts.moved++;
  return rewriteAttrBlock(line, block, { at: String(newAt) });
}

/** Is `quote` still certain to name the same passage of the block now at `newAt`? */
function quoteStillFirst(
  ctx: LineContext,
  quote: string,
  at: number,
  newAt: number,
  sameStart: boolean,
): boolean {
  // An empty quote names no passage, so no rewrite can make it ambiguous.
  if (quote === "") return true;
  // Bytes copied or text unchanged prove it only while a block still starts
  // there: a reshape can merge the copied lines into a larger block.
  if (sameStart && (ctx.verbatimStarts.has(at) || sameText(ctx, at, newAt))) return true;
  // Otherwise only a passage that was the block's one occurrence and still
  // is one: where the disk block had it twice, the first may be the one the
  // edit removed, and the one left a different passage.
  return (
    occurrences(ctx.oldTexts.get(at) ?? [], quote) === 1 &&
    occurrences(ctx.texts.get(newAt) ?? [], quote) === 1
  );
}

/**
 * An `at` naming no line of the disk body (0, past the end) named nothing: it
 * is left as written while it still names nothing, and otherwise loses its
 * anchor, so it does not come to name a block it never meant.
 * `undefined` means the line number is in range.
 */
function outOfRange(
  line: string,
  block: AttrBlock,
  at: number,
  ctx: LineContext,
): string | null | undefined {
  if (at < 1) return line;
  if (at <= ctx.oldLineCount) return undefined;
  if (at > ctx.newLineCount) return line;
  return unanchor(line, block, ctx);
}

/**
 * An `at` that named no block on disk (past the end, or a line between
 * blocks) has nowhere to follow: a comment becomes document-level, and so
 * does a highlight, which never named a passage, each counted as a broken
 * anchor cleared rather than as this edit's doing. It loses its `quote` with
 * its `at` (SPEC 2.4: a quote is a passage of the block `at` names) but
 * keeps its id, so its replies keep their thread.
 */
function unanchor(line: string, block: AttrBlock, ctx: LineContext): string | null {
  // A reply stays in its thread and is not counted (as in `goneWithLine`).
  if (attrValue(block, "re") === undefined) ctx.counts.brokenAnchorsCleared++;
  return rewriteAttrBlock(line, block, { at: null, quote: null });
}

/**
 * The disk line whose block a comment is about: `at` itself when a block
 * starts there, or, for a line inside a block that is gone from the line map
 * because the block was written afresh, that block's start if it survived.
 */
function anchorStart(at: number, ctx: LineContext): number {
  if (ctx.oldStarts.has(at)) return at;
  const owner = ctx.oldOwners.get(at);
  return owner !== undefined && ctx.lineMap.has(owner) ? owner : at;
}

/**
 * Where the block a comment is about now starts, or undefined if it is gone.
 * Where a reshape merged its line into a larger block, the comment is about
 * the block that now holds that line (`sameStart` false).
 */
function newAnchor(
  at: number,
  ctx: LineContext,
): { start: number; startAt: number; sameStart: boolean } | undefined {
  const start = anchorStart(at, ctx);
  const copiedTo = ctx.lineMap.get(start);
  if (copiedTo === undefined) return undefined;
  const sameStart = ctx.newStarts.has(copiedTo);
  const startAt = sameStart ? copiedTo : (ctx.newOwners.get(copiedTo) ?? copiedTo);
  return { start, startAt, sameStart };
}

/** The rewritten line, or null to remove it. */
function remapLine(line: string, ctx: LineContext): string | null {
  const brace = line.indexOf("{");
  const block = brace === -1 ? null : parseAttrBlock(line, brace);
  const atRaw = block ? attrValue(block, "at") : undefined;
  // An `at` that is not a line number is left as written.
  if (!block || atRaw === undefined || !/^\d+$/.test(atRaw)) return line;
  const at = Number(atRaw);
  const outside = outOfRange(line, block, at, ctx);
  if (outside !== undefined) return outside;
  const newAt = ctx.lineMap.get(at);
  // One naming a kept line where no block began follows that line; one whose
  // line is gone, start or not, goes with it (below) unless the block holding
  // that line survived, written afresh, so neither drifts.
  if (!ctx.oldStarts.has(at) && newAt !== undefined) {
    return followLine(line, block, newAt, at, ctx);
  }
  const anchor = newAnchor(at, ctx);
  if (anchor === undefined) {
    return ctx.oldOwners.has(at) ? goneWithLine(line, block, ctx) : unanchor(line, block, ctx);
  }
  return moveTo(line, block, at, anchor, ctx);
}

/** A comment on a surviving block, moved to where that block now starts. */
function moveTo(
  line: string,
  block: AttrBlock,
  at: number,
  { start, startAt, sameStart }: { start: number; startAt: number; sameStart: boolean },
  ctx: LineContext,
): string | null {
  const quote = attrValue(block, "quote");
  // SPEC 2.4: a quote needs a paragraph, a heading or a table. One on any
  // other block (a directive opener, code) never named a passage this can
  // find again, so it is left as written, as the checker's `bad-comment`.
  const lost =
    quote !== undefined &&
    ctx.oldTexts.has(start) &&
    !quoteStillFirst(ctx, quote, start, startAt, sameStart);
  // A highlight is its quote (SPEC 2.4: a leaf comment is a highlight when
  // it has one), so one whose passage cannot be found again goes rather
  // than come to cover a whole block, perhaps one pasted in its place.
  if (lost && isHighlight(line, block)) return goneWithLine(line, block, ctx);
  const set: Record<string, string | null> = {};
  if (startAt !== at) {
    set.at = String(startAt);
    ctx.counts.moved++;
  }
  if (lost) {
    set.quote = null;
    ctx.counts.quoteDropped++;
  }
  return Object.keys(set).length === 0 ? line : rewriteAttrBlock(line, block, set);
}

export function remapComments(
  lines: string[],
  lineMap: Map<number, number>,
  verbatimStarts: Set<number>,
  newBody: string,
  oldBody: string,
): CommentRemapResult {
  const disk = blockStarts(oldBody);
  const now = blockStarts(newBody);
  const ctx: LineContext = {
    lineMap,
    verbatimStarts,
    texts: textIndex(newBody),
    oldTexts: textIndex(oldBody),
    oldStarts: disk.starts,
    oldOwners: disk.owners,
    newStarts: now.starts,
    newOwners: now.owners,
    oldLineCount: lineCount(oldBody),
    newLineCount: lineCount(newBody),
    counts: {
      moved: 0,
      quoteDropped: 0,
      madeDocumentLevel: 0,
      highlightsDropped: 0,
      repliesDetached: 0,
      brokenAnchorsCleared: 0,
    },
    droppedIds: new Set(),
  };
  const out: string[] = [];
  let depth = 0;
  let fence: string | null = null;
  /** Indexes in `out` of top-level comment lines: the only ones rewritten. */
  const topLevel: TopLevel[] = [];
  for (const line of lines) {
    // A fenced code block in a comment's text is code: nothing in it opens or
    // closes a directive, as in the body reader.
    if (fence !== null) {
      if (line === fence) fence = null;
      out.push(line);
      continue;
    }
    if (line.startsWith("```")) {
      fence = /^`+/.exec(line)?.[0] ?? "```";
      out.push(line);
      continue;
    }
    const isComment = depth === 0 && COMMENT_LINE.test(line);
    const next = isComment ? remapLine(line, ctx) : line;
    if (isComment && next !== null) topLevel.push({ k: out.length });
    // The same opener test as the body reader, so depth cannot drift.
    if (isDirectiveOpen(line)) depth++;
    else if (CLOSER.test(line)) depth = Math.max(0, depth - 1);
    if (next !== null) out.push(next);
  }
  orphanReplies(out, topLevel, ctx);
  const changed = out.length !== lines.length || out.some((l, k) => l !== lines[k]);
  return { lines: out, changed, counts: ctx.counts };
}
