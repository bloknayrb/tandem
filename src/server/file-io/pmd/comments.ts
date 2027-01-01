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

import { type AttrBlock, attrId, attrValue, rewriteAttrBlock } from "../../../shared/pmd/attrs.js";
import { directiveLine, isCloserLine, isDirectiveOpen } from "../../../shared/pmd/block-starts.js";
import { isBlankText, leadingSpace } from "../../../shared/pmd/columns.js";
import { trimBlanks } from "../../../shared/pmd/space.js";
import {
  type BodyIndex,
  type IndexedBlock,
  indexBody,
  joins,
  quoteSurvives,
  uniqueHolder,
} from "./anchor.js";
import { type ListBlock, type PmdBlock, parseBody, type QuoteBlock } from "./blocks.js";
import { PAIR_MIN_SAME_KIND, textSimilarity } from "./pair.js";
import { MIN_LED_QUOTE, staleHolderAt } from "./stale-at.js";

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

/**
 * The line a comment starts on: `thread` with text of its own up to a closing
 * line, `mark` without. One whose attribute block can't be read is a comment's too.
 */
export function commentLine(line: string): "thread" | "mark" | null {
  const at = directiveLine(line);
  if (at?.name !== "comment") return null;
  const rest = trimBlanks(line.slice(line.indexOf(at.name) + at.name.length));
  if (rest !== "" && !rest.startsWith("{")) return null;
  return at.kind === "open" || at.kind === "bad" ? "thread" : "mark";
}

/**
 * How many comments (replies included) a comments section holds. With a
 * `cap`, a raw count at or under it is returned as is: lines inside code or
 * HTML blocks can only lower it, so the body parse runs only when the count
 * could pass the cap, and a caller compares the result with the cap alone.
 */
export function countComments(lines: readonly string[], cap?: number): number {
  const at: number[] = [];
  lines.forEach((line, k) => {
    if (commentLine(line)) at.push(k + 1);
  });
  if (at.length === 0 || (cap !== undefined && at.length <= cap)) return at.length;
  // A comment line in a code or HTML block is that block's text, as the
  // remap's top-level scan takes it.
  const skip = new Set<number>();
  for (const b of parseBody(lines.join("\n")).blocks) codeLines(b, skip);
  return at.filter((n) => !skip.has(n)).length;
}

interface LineContext {
  lineMap: Map<number, number>;
  disk: BodyIndex;
  now: BodyIndex;
  counts: CommentRemapCounts;
  /** Ids of the highlights this remap removed. */
  droppedIds: Set<string>;
  /** New block start to the disk block written there, built on first use. */
  origins?: Map<number, number>;
}

/** A top-level comment line's index in the output. */
interface TopLevel {
  k: number;
}

export function attrsOf(line: string): AttrBlock | null {
  return directiveLine(line)?.attrs ?? null;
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
  return commentLine(line) === "mark" && attrValue(block, "quote") !== undefined;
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
 * Is `now`, in `b`'s place in its raw table, still `b` rewritten rather than
 * retyped: as in body pairing (`PAIR_MIN_SAME_KIND`), some text in common.
 */
function sameSlot(b: IndexedBlock, now: IndexedBlock): boolean {
  if (now.key === b.key) return true;
  return textSimilarity(b.text ?? b.key, now.text ?? now.key) >= PAIR_MIN_SAME_KIND;
}

/** Does `now` hold the blocks of `was`, unchanged but for the one at `pos`? */
function editedInPlace(was: IndexedBlock[], now: IndexedBlock[], pos: number): boolean {
  return was.length === now.length && was.every((w, x) => x === pos || w.key === now[x].key);
}

/**
 * The block the save paired `b` with: the one written where `b`'s first line
 * went (copied, rewritten in place or moved). A block paired by kind alone
 * with unrelated text keeps no origin, so it is not found here. A block
 * inside a raw table follows its directive, to the block of the same kind at
 * the same place in the directive's new content while nothing else in it
 * changed, and otherwise to the block with its unchanged text.
 */
function pairedTarget(b: IndexedBlock, ctx: LineContext): IndexedBlock | undefined {
  if (b.raw) {
    const to = ctx.lineMap.get(b.raw.start);
    const list = to === undefined ? undefined : ctx.now.rawInner.get(to);
    if (!list) return undefined;
    const was = ctx.disk.rawInner.get(b.raw.start) ?? [];
    // A place is still the same block when nothing else in the directive
    // changed (this block edited in place). Otherwise blocks may have been
    // added or removed and places shifted: only the block whose text is
    // unchanged, once in each directive, is the same one.
    if (editedInPlace(was, list, b.raw.pos)) {
      const inner = list[b.raw.pos];
      return inner.kind === b.kind && sameSlot(b, inner) ? inner : undefined;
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

/**
 * Does `now` have, beside the quote on one side, all of `was`'s text there,
 * up to `limit` characters (fewer only where `was` itself ends)? "open":
 * yes, but `was` ends there and `now` runs on, so that side told nothing.
 */
function keepsContext(
  was: string,
  i: number,
  now: string,
  k: number,
  step: 1 | -1,
  limit = LED_CONTEXT,
): boolean | "open" {
  for (let x = 0; x < limit; x++) {
    const a = was[i + step * x];
    if (a === undefined) return now[k + step * x] === undefined || "open";
    if (now[k + step * x] !== a) return false;
  }
  return true;
}

/**
 * A holder away from where `b` went keeps `b`'s text on both sides of the
 * quote. Where `b` ended on one side and the holder runs on, that side tells
 * new text with the same words from `b` apart by nothing, so the other side
 * must keep twice as much.
 */
function keepsBothSides(was: string, i: number, end: number, now: string, k: number, kEnd: number) {
  const left = keepsContext(was, i - 1, now, k - 1, -1);
  const right = keepsContext(was, end, now, kEnd, 1);
  if (left === false || right === false) return false;
  if (left === "open") return keepsContext(was, end, now, kEnd, 1, 2 * LED_CONTEXT) === true;
  if (right === "open") return keepsContext(was, i - 1, now, k - 1, -1, 2 * LED_CONTEXT) === true;
  return true;
}

/** Is the character beside a quote's edge different now, and joined to the quote in either text? */
function edgeRunsIn(was: string | undefined, now: string | undefined, edge: string): boolean {
  return was !== now && (joins(was, edge) || joins(now, edge));
}

/** The disk block the save wrote to start at `start` in the new body, if any. */
function originOf(start: number, ctx: LineContext): number | undefined {
  if (!ctx.origins) {
    // Built once per save: a lookup per call scanned every disk block.
    ctx.origins = new Map();
    for (const from of ctx.disk.starts.keys()) {
      const to = ctx.lineMap.get(from);
      if (to !== undefined && !ctx.origins.has(to)) ctx.origins.set(to, from);
    }
  }
  return ctx.origins.get(start);
}

/**
 * Was `was` merged into the block the disk block at `from` went to: `from` is
 * a passage beside it, or beyond passages that, like `was`, were all merged
 * away (no block was written where any of them went)?
 */
function mergedInto(was: IndexedBlock, from: number, ctx: LineContext): boolean {
  // `was` itself must be gone: one written somewhere is not merged anywhere.
  if (ctx.lineMap.get(was.start) !== undefined) return false;
  const list = ctx.disk.passages;
  const a = list.indexOf(was);
  const z = list.findIndex((p) => p.start === from);
  if (a === -1 || z === -1) return false;
  const [lo, hi] = a < z ? [a, z] : [z, a];
  return list.slice(lo + 1, hi).every((p) => ctx.lineMap.get(p.start) === undefined);
}

/**
 * Is `now` (written from no disk block) a piece of `was` split apart: its
 * text is part of `was`'s, and the nearest block on either side that has a
 * disk origin, past other pieces with none, is where `was` went?
 */
function splitFrom(was: IndexedBlock, now: IndexedBlock, ctx: LineContext): boolean {
  const piece = now.text?.trim();
  if (!piece || !was.text?.includes(piece)) return false;
  const list = ctx.now.passages;
  const at = list.indexOf(now);
  return ([-1, 1] as const).some((d) => {
    for (let x = at + d; x >= 0 && x < list.length; x += d) {
      const from = originOf(list[x].start, ctx);
      if (from !== undefined) return from === was.start;
    }
    return false;
  });
}

/**
 * How the block holding the quote now came from `was` (the disk block that
 * held it): the same block, written where `was` went; a block `was` was
 * merged into; a block written from no disk block next to the one `was` went
 * to, past other such blocks, holding part of `was`'s text (a piece of a
 * split); or one written from no disk block elsewhere
 * ("moved": `was` moved, or new text). A block written from another disk
 * block (null) is that block, which has gained the same words.
 */
function relation(
  was: IndexedBlock,
  now: IndexedBlock,
  ctx: LineContext,
): "same" | "merged" | "split" | "moved" | null {
  const from = originOf(now.start, ctx);
  if (from === was.start) return "same";
  if (from !== undefined) return mergedInto(was, from, ctx) ? "merged" : null;
  return splitFrom(was, now, ctx) ? "split" : "moved";
}

/**
 * Is the new holder still `b`'s passage, rather than another block that has
 * gained the same words, or the same block with an edit run into the quote
 * mid-word ("12%" now inside "112%")? It must have come from `b` (`relation`);
 * no edit may change a character joined to the quote's edge; and some text
 * beside the quote must match, up to `LED_CONTEXT` characters. Without any,
 * a split's second half still holds it where no side disagrees (the text ends
 * there), and a quote that was the whole of `b` is held by the block `b` was
 * merged into, at either end of it.
 */
function contextHeld(
  was: IndexedBlock,
  now: IndexedBlock,
  quote: string,
  ctx: LineContext,
  wasText: string,
): boolean {
  const how = relation(was, now, ctx);
  const text = now.text as string;
  const i = wasText.indexOf(quote);
  const k = text.indexOf(quote);
  const end = i + quote.length;
  const kEnd = k + quote.length;
  if (edgeRunsIn(wasText[i - 1], text[k - 1], quote[0])) return false;
  if (edgeRunsIn(wasText[end], text[kEnd], quote[quote.length - 1])) return false;
  // A whole-block quote: the block it was merged into holds it at one end.
  if (i === 0 && end === wasText.length) {
    return how === "merged" && (k === 0 || kEnd === text.length);
  }
  // A block away from where `b` went ("moved", or another disk block's): `b`
  // moved, perhaps into another block, or new text has the same words. Only
  // `b`'s own text beside the quote, whole on both sides, tells them apart.
  if (how === "moved" || how === null) {
    return keepsBothSides(wasText, i, end, text, k, kEnd);
  }
  const left = sideAgrees(wasText, i - 1, text, k - 1, -1);
  const right = sideAgrees(wasText, end, text, kEnd, 1);
  return relatedHeld(how, left, right);
}

/**
 * For a holder that came from `b` (the same block, one it was merged into, or
 * a piece of its split), given how far each side of the quote agrees
 * (`sideAgrees`): does it still hold the passage?
 */
function relatedHeld(how: "same" | "merged" | "split", left: number, right: number): boolean {
  // A merge keeps `b`'s text beside the quote: nothing there may disagree.
  if (how === "merged" && (left === -1 || right === -1)) return false;
  if (left > 0 || right > 0) return true;
  // Nothing beside it matches, but nothing disagrees: the text ends there, in
  // `b` itself or in the other half of its split.
  return how !== "merged" && left === 0 && right === 0;
}

/**
 * Step 4: the quote is long enough to mean something and occurs exactly once
 * in the whole disk body (in `b`) and exactly once in the whole new body, and
 * the block holding it now came from `b` and still has the text that stood
 * beside it (`contextHeld`): it holds the passage the comment named. This
 * finds the half of a split paragraph that kept it, and the paragraph two were
 * merged into.
 */
function quoteLed(b: IndexedBlock, quote: string, ctx: LineContext): IndexedBlock | undefined {
  if (quote.length < MIN_LED_QUOTE) return undefined;
  const was = uniqueHolder(ctx.disk, quote);
  // A quote in a raw table's cells is held by the directive, not its inner table.
  if (was === undefined || (was.start !== b.start && was.start !== b.raw?.start)) return undefined;
  const now = uniqueHolder(ctx.now, quote);
  if (now === undefined || !contextHeld(was, now, quote, ctx, b.text as string)) return undefined;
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
 * names. One on a block with no passage text named no passage this can find
 * again, so it is left as written, as the checker's `bad-comment`; one the
 * block never held is `staleQuote`'s.
 */
function judgedQuote(b: IndexedBlock, block: AttrBlock): string | undefined {
  const quote = attrValue(block, "quote");
  return quote !== undefined && b.text?.includes(quote) ? quote : undefined;
}

/**
 * A quote the disk block's passage text does not hold (as when the reader
 * now reads `_draft_` as emphasis, so the text is `draft`). Left as written
 * while its block is unchanged; once the block is edited, the comment loses
 * its anchor rather than keep one that names nothing, or the wrong text.
 */
function staleQuote(b: IndexedBlock, block: AttrBlock): boolean {
  const quote = attrValue(block, "quote");
  return quote !== undefined && b.text !== undefined && !b.text.includes(quote);
}

/**
 * Did block `b` come through this save with its text unchanged: the one
 * block of its text in both bodies, or the block the save paired it with
 * (which tells apart blocks of the same text)?
 */
function unchanged(b: IndexedBlock, ctx: LineContext): boolean {
  return exactSurvivor(b, ctx) !== undefined || pairedTarget(b, ctx)?.key === b.key;
}

/** The comment on disk block `b`, rewritten for where it goes. */
function moveComment(
  line: string,
  block: AttrBlock,
  at: number,
  b: IndexedBlock,
  ctx: LineContext,
) {
  // A highlight is its quote and means nothing without an anchor, so a
  // stale one follows its block as before rather than be deleted.
  if (staleQuote(b, block) && !unchanged(b, ctx) && !isHighlight(line, block)) {
    return goneWithLine(line, block, ctx);
  }
  const quote = judgedQuote(b, block);
  const target = resolveTarget(b, quote, ctx);
  if (target === null) return goneWithLine(line, block, ctx);
  const lost = quote !== undefined && !target.keepQuote;
  // A highlight is its quote (SPEC 2.4), so one whose passage cannot be found
  // again goes rather than come to cover a whole block.
  if (lost && isHighlight(line, block)) return goneWithLine(line, block, ctx);
  const set: Record<string, string | null> = {};
  // `at` may name a definitions line above its block (`indexBody`): it is
  // kept as written while it still names the block, and a comment counts as
  // moved exactly when its `at` is rewritten.
  if (target.start !== at && ctx.now.starts.get(at)?.start !== target.start) {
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
  // A stale `at` (lines added or taken out above it outside Tandem) follows
  // its quote's one holder, as the read does (`stale-at.ts`).
  const holder = staleHolderAt(ctx.disk, atRaw, attrValue(block, "quote"));
  if (holder) return moveComment(line, block, at, holder, ctx);
  const outside = outOfRange(line, block, at, ctx);
  if (outside !== undefined) return outside;
  const b = ctx.disk.starts.get(at);
  return b ? moveComment(line, block, at, b, ctx) : brokenAnchor(line, block, at, ctx);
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
  if (!before || !after) return output;
  // A stale comment, invalid on disk, is checked too once it followed its quote.
  const healed = () =>
    staleHolderAt(ctx.disk, attrValue(before, "at"), attrValue(before, "quote")) !== undefined;
  if (!validIn(ctx.disk, before) && !healed()) return output;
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
  const top = topLevelCommentLines(lines);
  lines.forEach((line, k) => {
    if (top.has(k + 1)) remapTopLevel(line, r, ctx);
    else r.out.push(line);
  });
  return r;
}

/**
 * The lines (1-based) of the comments that sit at the section's top level, each
 * with the line its content ends before.
 * Lines are scanned in order, counting directive depth on opener and closer
 * lines, as a comment line names a block however the body reader takes it
 * (one whose attribute block the reader refuses, an id with a `.` in it, is
 * folded into the text around it, yet still opens and closes a thread). The parsed
 * blocks say which lines take part: none in a code block, and in a top-level
 * list or quote only a line at column 0 (a lazy line), since the reader ends
 * a directive opened inside an item or quote at that container's end.
 */
export function topLevelCommentLines(lines: string[]): Map<number, number> {
  const out = new Map<number, number>();
  const skip = new Set<number>();
  for (const b of parseBody(lines.join("\n")).blocks) {
    codeLines(b, skip);
    if (b.kind === "leaf") continue;
    const lazy = lazyLines(b, lines);
    for (const l of b.lines) if (!lazy.has(l.abs)) skip.add(l.abs);
  }
  let depth = 0;
  let open: number | undefined;
  lines.forEach((line, k) => {
    if (skip.has(k + 1)) return;
    const comment = commentLine(line);
    if (depth === 0 && comment) {
      out.set(k + 1, k + 2);
      if (comment === "thread") open = k + 1;
    }
    if (isDirectiveOpen(line) !== null || comment === "thread") depth++;
    else if (isCloserLine(line)) {
      depth = Math.max(0, depth - 1);
      if (depth > 0 || open === undefined) return;
      out.set(open, k + 1);
      open = undefined;
    }
  });
  if (open !== undefined) out.set(open, lines.length + 1);
  return out;
}

/**
 * The lazy lines of a top-level list or quote: those the reader took into it
 * without its own indentation, a line of an item indented less than the
 * item's content column (its marker line aside), or a quote line with no `>`.
 */
function lazyLines(b: ListBlock | QuoteBlock, lines: string[]): Set<number> {
  const out = new Set<number>();
  const raw = (abs: number) => lines[abs - 1] ?? "";
  if (b.kind === "quote") {
    for (const l of b.lines) if (!/^ {0,3}>/.test(raw(l.abs))) out.add(l.abs);
    return out;
  }
  for (const it of b.items) {
    it.lines.forEach((l, k) => {
      const text = raw(l.abs);
      if (k > 0 && !isBlankText(text) && leadingSpace(text, 0).cols < it.contentCol) out.add(l.abs);
    });
  }
  return out;
}

/** The lines of every code block in `b`, at any depth of lists and quotes. */
function codeLines(b: PmdBlock, into: Set<number>): void {
  if (b.kind === "leaf") {
    // HTML too: the reader keeps an HTML block raw, so a line in it is not
    // a comment, and rewriting it would edit raw HTML.
    // (Directive lines are raw blocks too, but do not start with `<`.)
    const raw = b.node.type === "html" && /^ {0,3}</.test(b.node.value);
    if (b.node.type === "code" || raw) for (const l of b.lines) into.add(l.abs);
    return;
  }
  const children = b.kind === "list" ? b.items.flatMap((it) => it.children) : b.children;
  for (const c of children) codeLines(c, into);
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
