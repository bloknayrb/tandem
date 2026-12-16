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
 * Each comment's block is found again by one ordered rule (`resolveTarget`):
 * the block that survived text-identical and unique; else the block the save
 * paired it with, while the quote survives there; else the one block holding
 * a unique quote (a split or a merge); else the paired block without the
 * quote (a highlight, which is its quote, is dropped); else none, and the
 * comment becomes whole-document (a highlight is dropped). Every result is
 * then checked against the new body (`checkResult`); a failure is a bug,
 * repaired and counted, never written. What this reports is counts only,
 * never comment text or authors: a save notice can reach Claude.
 */

import {
  type BodyIndex,
  type IndexedBlock,
  indexBody,
  joins,
  quoteSurvives,
  uniqueHolder,
} from "./anchor.js";
import { type AttrBlock, attrId, attrValue, parseAttrBlock, rewriteAttrBlock } from "./attrs.js";
import { isDirectiveOpen } from "./blocks.js";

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
  /**
   * Results that failed the check against the new body, repaired (made
   * whole-document, or a highlight dropped). Always 0 unless the remap has a
   * bug; the fuzz test holds it there.
   */
  invariantRepairs: number;
}

export interface CommentRemapResult {
  lines: string[];
  changed: boolean;
  counts: CommentRemapCounts;
}

const COMMENT_LINE = /^(:::|::) comment(?= |$)/;
const CLOSER = /^:{3,}$/;
/** A quote shorter than this is too common to find again by its text alone. */
const MIN_LED_QUOTE = 3;

interface LineContext {
  lineMap: Map<number, number>;
  disk: BodyIndex;
  now: BodyIndex;
  counts: CommentRemapCounts;
  /** Ids of the highlights this remap removed. */
  droppedIds: Set<string>;
}

/** A top-level comment line's index in the output. */
interface TopLevel {
  k: number;
}

function attrsOf(line: string): AttrBlock | null {
  const brace = line.indexOf("{");
  return brace === -1 ? null : parseAttrBlock(line, brace);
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
    const block = attrsOf(line);
    const re = block ? attrValue(block, "re") : undefined;
    if (!block || re === undefined || !ctx.droppedIds.has(re)) return;
    out[k] = rewriteAttrBlock(line, block, { re: null });
    // One that still names a block with `at` stays on that block, as a
    // comment of its own.
    if (attrValue(block, "at") === undefined) ctx.counts.madeDocumentLevel++;
    else ctx.counts.repliesDetached++;
  });
}

/** SPEC 2.4: a comment with no content (a leaf) is a highlight when it has a quote. */
function isHighlight(line: string, block: AttrBlock): boolean {
  return line.startsWith(":: ") && attrValue(block, "quote") !== undefined;
}

/**
 * A comment whose block is gone: a highlight goes with it, and a comment (a
 * leaf with no quote included) becomes document-level (a reply stays in its
 * parent's thread).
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
  if (at <= ctx.disk.lineCount) return undefined;
  if (at > ctx.now.lineCount) return line;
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
 * An `at` on a line where no block starts names no block (SPEC 2.4), so it is
 * never snapped onto the block holding that line: it follows its line while
 * the line is kept, and is otherwise cleared as broken (a highlight kept,
 * whole-document, rather than deleted for an anchor it never had).
 */
function brokenAnchor(line: string, block: AttrBlock, at: number, ctx: LineContext) {
  const newAt = ctx.lineMap.get(at);
  if (newAt !== undefined) {
    if (newAt === at) return line;
    ctx.counts.moved++;
    return rewriteAttrBlock(line, block, { at: String(newAt) });
  }
  return unanchor(line, block, ctx);
}

/** Step 2: the block survived text-identical, and its text is unique in both bodies. */
function exactSurvivor(b: IndexedBlock, ctx: LineContext): IndexedBlock | undefined {
  if (ctx.disk.keyCount.get(b.key) !== 1 || ctx.now.keyCount.get(b.key) !== 1) return undefined;
  return ctx.now.byKey.get(b.key);
}

/**
 * The block the save paired `b` with: the one written where `b`'s first line
 * went (copied, rewritten in place or moved). A block paired by kind alone
 * with unrelated text keeps no origin, so it is not found here. A block
 * inside a raw table follows its directive, to the block of the same kind at
 * the same place in the directive's new content while the directive holds as
 * many blocks, and otherwise to the block with its unchanged text.
 */
function pairedTarget(b: IndexedBlock, ctx: LineContext): IndexedBlock | undefined {
  if (b.raw) {
    const to = ctx.lineMap.get(b.raw.start);
    const list = to === undefined ? undefined : ctx.now.rawInner.get(to);
    if (!list) return undefined;
    const was = ctx.disk.rawInner.get(b.raw.start) ?? [];
    // With as many inner blocks as before, a place is still the same block.
    // Otherwise one was added or removed and places shifted: only the block
    // whose text is unchanged, once in each directive, is the same one.
    if (list.length === was.length) {
      const inner = list[b.raw.pos];
      return inner?.kind === b.kind ? inner : undefined;
    }
    const same = (l: IndexedBlock[]) => l.filter((c) => c.key === b.key);
    const now = same(list);
    return now.length === 1 && same(was).length === 1 ? now[0] : undefined;
  }
  const to = ctx.lineMap.get(b.start);
  if (to === undefined) return undefined;
  // A reshape can merge the line into a larger block: then it is that block.
  return ctx.now.starts.get(to) ?? ctx.now.starts.get(ctx.now.owners.get(to) ?? -1);
}

/** Characters of `b`'s own text on each side of the quote that the new holder is checked against. */
const LED_CONTEXT = 8;

/**
 * Characters beside the quote (at `i` in `was`, `k` in `now`) that agree, on
 * one side, up to `LED_CONTEXT`; -1 if they disagree before either text ends
 * there. A side where one text ends agrees: that is where a split cut it, or
 * where the block it was merged into begins.
 */
function sideAgrees(was: string, i: number, now: string, k: number, step: 1 | -1): number {
  let n = 0;
  for (let x = 0; x < LED_CONTEXT; x++) {
    const a = was[i + step * x];
    const c = now[k + step * x];
    if (a === undefined || c === undefined) return n;
    if (a !== c) return -1;
    n++;
  }
  return n;
}

/** Is the character beside a quote's edge different now, and joined to the quote in either text? */
function edgeRunsIn(was: string | undefined, now: string | undefined, edge: string): boolean {
  return was !== now && (joins(was, edge) || joins(now, edge));
}

/**
 * Is the new holder still `b`'s passage, rather than another block that has
 * just gained the same words, or the same block with an edit run into the
 * quote mid-word ("12%" now inside "112%")? No edit may change a character
 * joined to the quote's edge, and some text beside the quote must match, up
 * to `LED_CONTEXT` characters. Without any, only two holders still qualify:
 * a block the save wrote from no disk block (a split's second half) where no
 * side disagrees, and, for a quote that was the whole of `b`, the block `b`
 * was merged into.
 */
function contextHeld(was: string, now: IndexedBlock, quote: string, ctx: LineContext): boolean {
  const text = now.text as string;
  const i = was.indexOf(quote);
  const k = text.indexOf(quote);
  const end = i + quote.length;
  const kEnd = k + quote.length;
  if (edgeRunsIn(was[i - 1], text[k - 1], quote[0])) return false;
  if (edgeRunsIn(was[end], text[kEnd], quote[quote.length - 1])) return false;
  // The quote was all of `b`, so no text of `b`'s is left to check it
  // against: only a paragraph merged into the one before it, which ends the
  // holder and keeps that block's origin, still holds it.
  if (i === 0 && end === was.length) return kEnd === text.length && hasDiskOrigin(now.start, ctx);
  const left = sideAgrees(was, i - 1, text, k - 1, -1);
  const right = sideAgrees(was, end, text, kEnd, 1);
  if (left > 0 || right > 0) return true;
  // Nothing beside the quote matches. A split's second half (no disk origin)
  // still holds it when neither side disagrees: the text ends there.
  return left === 0 && right === 0 && !hasDiskOrigin(now.start, ctx);
}

/** Was a block on disk written to start at `start` in the new body? */
function hasDiskOrigin(start: number, ctx: LineContext): boolean {
  for (const from of ctx.disk.starts.keys()) if (ctx.lineMap.get(from) === start) return true;
  return false;
}

/**
 * Step 4: the quote is long enough to mean something and occurs exactly once
 * in the whole disk body (in `b`) and exactly once in the whole new body, and
 * the block holding it now still has the text that stood beside it in `b`
 * (`contextHeld`): it holds the passage the comment named. This finds
 * the half of a split paragraph that kept it, and the paragraph two were
 * merged into.
 */
function quoteLed(b: IndexedBlock, quote: string, ctx: LineContext): IndexedBlock | undefined {
  if (quote.length < MIN_LED_QUOTE) return undefined;
  const was = uniqueHolder(ctx.disk, quote);
  // A quote in a raw table's cells is held by the directive, not its inner table.
  if (was === undefined || (was.start !== b.start && was.start !== b.raw?.start)) return undefined;
  const now = uniqueHolder(ctx.now, quote);
  if (now === undefined || !contextHeld(b.text as string, now, quote, ctx)) return undefined;
  // And back from a directive to its inner table, for a comment on that table.
  if (!b.raw) return now;
  return (
    ctx.now.rawInner.get(now.start)?.find((c) => c.kind === b.kind && c.text === now.text) ?? now
  );
}

interface Target {
  start: number;
  keepQuote: boolean;
}

/**
 * Where the comment on disk block `b` goes, by the ordered rule; `quote` is
 * undefined when there is none to judge. Null: no block holds it any more.
 */
function resolveTarget(
  b: IndexedBlock,
  quote: string | undefined,
  ctx: LineContext,
): Target | null {
  const exact = exactSurvivor(b, ctx);
  if (exact) return { start: exact.start, keepQuote: true };
  const paired = pairedTarget(b, ctx);
  const intact =
    quote === undefined ||
    (paired?.text !== undefined && quoteSurvives(b.text as string, paired.text, quote));
  if (paired && intact) return { start: paired.start, keepQuote: true };
  const led = quote === undefined ? undefined : quoteLed(b, quote, ctx);
  if (led) return { start: led.start, keepQuote: true };
  return paired ? { start: paired.start, keepQuote: false } : null;
}

/**
 * The quote this remap judges: one in the passage text of the block `at`
 * names. Any other (on a block with no passage text, or one the block never
 * held) named no passage this can find again, so it is left as written, as
 * the checker's `bad-comment`.
 */
function judgedQuote(b: IndexedBlock, block: AttrBlock): string | undefined {
  const quote = attrValue(block, "quote");
  return quote !== undefined && b.text?.includes(quote) ? quote : undefined;
}

/** The comment on disk block `b`, rewritten for where it goes. */
function moveComment(line: string, block: AttrBlock, b: IndexedBlock, ctx: LineContext) {
  const quote = judgedQuote(b, block);
  const target = resolveTarget(b, quote, ctx);
  if (target === null) return goneWithLine(line, block, ctx);
  const lost = quote !== undefined && !target.keepQuote;
  // A highlight is its quote (SPEC 2.4), so one whose passage cannot be found
  // again goes rather than come to cover a whole block.
  if (lost && isHighlight(line, block)) return goneWithLine(line, block, ctx);
  const set: Record<string, string | null> = {};
  if (target.start !== b.start) {
    set.at = String(target.start);
    ctx.counts.moved++;
  }
  if (lost) {
    set.quote = null;
    ctx.counts.quoteDropped++;
  }
  return Object.keys(set).length === 0 ? line : rewriteAttrBlock(line, block, set);
}

/** The rewritten line, or null to remove it. */
function remapLine(line: string, ctx: LineContext): string | null {
  const block = attrsOf(line);
  const atRaw = block ? attrValue(block, "at") : undefined;
  // An `at` that is not a line number is left as written.
  if (!block || atRaw === undefined || !/^\d+$/.test(atRaw)) return line;
  const at = Number(atRaw);
  const outside = outOfRange(line, block, at, ctx);
  if (outside !== undefined) return outside;
  const b = ctx.disk.starts.get(at);
  return b ? moveComment(line, block, b, ctx) : brokenAnchor(line, block, at, ctx);
}

/**
 * Is a comment valid against a body (SPEC 2.4)? `at`, if any, is a line where
 * a block starts (judged on the innermost one), and a quote is in that
 * block's passage text, which only a paragraph, heading or table has.
 */
function validIn(ix: BodyIndex, block: AttrBlock): boolean {
  const atRaw = attrValue(block, "at");
  if (atRaw === undefined) return true;
  const b = /^\d+$/.test(atRaw) ? ix.starts.get(Number(atRaw)) : undefined;
  if (!b) return false;
  const quote = attrValue(block, "quote");
  return quote === undefined || (b.text?.includes(quote) ?? false);
}

/**
 * The post-condition: a comment valid on disk is valid in the new body, and a
 * highlight never keeps an `at` without its quote. A failure is a bug in the
 * rule above; the comment is made whole-document (a highlight dropped) and
 * counted, so no invalid anchor is written.
 */
function checkResult(
  input: string,
  output: string | null,
  ctx: LineContext,
  countsBefore: CommentRemapCounts,
): string | null {
  if (output === null) return null;
  const before = attrsOf(input);
  const after = attrsOf(output);
  if (!before || !after || !validIn(ctx.disk, before)) return output;
  const lostQuote =
    isHighlight(input, before) &&
    attrValue(after, "quote") === undefined &&
    attrValue(after, "at") !== undefined;
  if (validIn(ctx.now, after) && !lostQuote) return output;
  // Count only the repaired outcome, not the one the remap had counted.
  Object.assign(ctx.counts, countsBefore);
  ctx.counts.invariantRepairs++;
  return goneWithLine(input, before, ctx);
}

/**
 * The other half of the post-condition: a `re` that named a comment on disk
 * still names one. `orphanReplies` makes this hold; a failure is counted and
 * repaired like the others.
 */
function checkReplies(
  out: string[],
  topLevel: TopLevel[],
  inputs: string[],
  ctx: LineContext,
): void {
  const idsIn = (lines: string[]) =>
    new Set(lines.map((l) => attrsOf(l)).flatMap((b) => (b ? [attrId(b)] : [])));
  const before = idsIn(inputs);
  const after = idsIn(topLevel.map((t) => out[t.k]));
  for (const { k } of topLevel) {
    const block = attrsOf(out[k]);
    const re = block ? attrValue(block, "re") : undefined;
    if (!block || re === undefined || after.has(re) || !before.has(re)) continue;
    ctx.counts.invariantRepairs++;
    out[k] = rewriteAttrBlock(out[k], block, { re: null });
  }
}

function newCounts(): CommentRemapCounts {
  return {
    moved: 0,
    quoteDropped: 0,
    madeDocumentLevel: 0,
    highlightsDropped: 0,
    repliesDetached: 0,
    brokenAnchorsCleared: 0,
    invariantRepairs: 0,
  };
}

interface Scanned {
  out: string[];
  /** Top-level comment lines kept: the only ones rewritten. */
  topLevel: TopLevel[];
  /** Every top-level comment line as it was on disk, removed ones included. */
  inputs: string[];
}

/** One pass over the section, remapping each top-level comment line. */
function scanSection(lines: string[], ctx: LineContext): Scanned {
  const r: Scanned = { out: [], topLevel: [], inputs: [] };
  let depth = 0;
  let fence: string | null = null;
  for (const line of lines) {
    // A fenced code block in a comment's text is code: nothing in it opens or
    // closes a directive, as in the body reader.
    if (fence !== null || line.startsWith("```")) {
      fence = fence === null ? (/^`+/.exec(line)?.[0] ?? "```") : line === fence ? null : fence;
      r.out.push(line);
      continue;
    }
    if (depth === 0 && COMMENT_LINE.test(line)) remapTopLevel(line, r, ctx);
    else r.out.push(line);
    // The same opener test as the body reader, so depth cannot drift.
    if (isDirectiveOpen(line)) depth++;
    else if (CLOSER.test(line)) depth = Math.max(0, depth - 1);
  }
  return r;
}

function remapTopLevel(line: string, r: Scanned, ctx: LineContext): void {
  r.inputs.push(line);
  const countsBefore = { ...ctx.counts };
  const next = checkResult(line, remapLine(line, ctx), ctx, countsBefore);
  if (next === null) return;
  r.topLevel.push({ k: r.out.length });
  r.out.push(next);
}

export function remapComments(
  lines: string[],
  lineMap: Map<number, number>,
  newBody: string,
  oldBody: string,
): CommentRemapResult {
  const ctx: LineContext = {
    lineMap,
    disk: indexBody(oldBody),
    now: indexBody(newBody),
    counts: newCounts(),
    droppedIds: new Set(),
  };
  const { out, topLevel, inputs } = scanSection(lines, ctx);
  orphanReplies(out, topLevel, ctx);
  checkReplies(out, topLevel, inputs, ctx);
  // Counts and nothing else: a log line can reach `tandem_diagnostics`.
  if (ctx.counts.invariantRepairs > 0) {
    console.warn(`[pmd] comment remap repaired ${ctx.counts.invariantRepairs} anchor(s)`);
  }
  const changed = out.length !== lines.length || out.some((l, k) => l !== lines[k]);
  return { lines: out, changed, counts: ctx.counts };
}
