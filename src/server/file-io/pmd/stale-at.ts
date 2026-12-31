/**
 * A comment whose `at=` went stale (SPEC 2.4): lines were added or taken out
 * above its block outside Tandem, so `at` now names another block, or none,
 * and that block does not hold the comment's `quote`. The read (`placeOf`) and
 * the save (`remapLine`) both ask this one rule, so the margin and the file
 * agree on where such a comment is.
 *
 * The evidence is the save's own bar for following a quote into another block
 * (`quoteLed`): a quote of at least `MIN_LED_QUOTE` characters that the whole
 * body holds exactly once. The context check `quoteLed` adds needs the block's
 * text from before the edit, which an outside edit does not leave. So if block N
 * was itself edited outside Tandem and lost the quote, and those characters
 * happen to stand once elsewhere, the comment goes there: the residual accepted
 * in the follow-ups plan (project files pmd-render/save-overflow).
 */
import { type BodyIndex, type IndexedBlock, uniqueHolder } from "./anchor.js";

/** A quote shorter than this is too common to find again by its text alone. */
export const MIN_LED_QUOTE = 3;

/**
 * May a block's lack of a quote be taken for a stale `at`? Only a block with
 * passage text of its own, outside a raw table directive (whose quote search
 * is its source lines').
 */
export function guessable(b: IndexedBlock): boolean {
  return b.text !== undefined && !b.raw && !(b.block.kind === "leaf" && b.block.inner);
}

/** Does the block `at` names fail to hold `quote`, in a way this rule judges? */
function lacksQuote(b: IndexedBlock | undefined, quote: string): boolean {
  return b === undefined || (guessable(b) && !(b.text as string).includes(quote));
}

/**
 * The one block holding `quote` when `b` (the block `at` names, undefined when
 * no block starts there) cannot; otherwise undefined.
 */
export function staleHolder(
  ix: BodyIndex,
  b: IndexedBlock | undefined,
  quote: string | undefined,
): IndexedBlock | undefined {
  if (quote === undefined || quote.length < MIN_LED_QUOTE || !lacksQuote(b, quote))
    return undefined;
  const holder = holderOf(ix, quote);
  return holder === b ? undefined : holder;
}

/** `uniqueHolder`, once per body and quote: a save asks it twice for each comment. */
const holders = new WeakMap<BodyIndex, Map<string, IndexedBlock | undefined>>();
function holderOf(ix: BodyIndex, quote: string): IndexedBlock | undefined {
  let known = holders.get(ix);
  if (!known) {
    known = new Map();
    holders.set(ix, known);
  }
  if (!known.has(quote)) known.set(quote, uniqueHolder(ix, quote));
  return known.get(quote);
}

/**
 * `staleHolder` for an `at` as written, which may name no line of the body. Only
 * the `at` the read takes (one to nine digits, `readSection`) is judged, so the
 * read and the save never disagree on one.
 */
export function staleHolderAt(
  ix: BodyIndex,
  atRaw: string | undefined,
  quote: string | undefined,
): IndexedBlock | undefined {
  if (atRaw === undefined || !/^\d{1,9}$/.test(atRaw)) return undefined;
  const at = Number(atRaw);
  if (at < 1) return undefined;
  const holder = staleHolder(ix, at <= ix.lineCount ? ix.starts.get(at) : undefined, quote);
  // A line inside the very block holding the quote (a raw table's row lines
  // included) names no block (SPEC 2.4), and is never snapped onto the one
  // around it (pmd-file.test.ts, round 25).
  return holder && within(ix, holder, at) ? undefined : holder;
}

function within(ix: BodyIndex, b: IndexedBlock, at: number): boolean {
  // A caption inside a raw table directive: the directive's lines are its too.
  const outer = b.raw ? ix.starts.get(b.raw.start) : undefined;
  return spans(b, at) || (outer !== undefined && spans(outer, at));
}

function spans(b: IndexedBlock, at: number): boolean {
  const { lines } = b.block;
  return lines.length > 0 && at >= lines[0].abs && at <= lines[lines.length - 1].abs;
}
