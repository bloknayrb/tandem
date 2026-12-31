/**
 * The block index a comment remap reads (SPEC 2.4), and the test for whether
 * a quoted passage survived an edit of its block.
 *
 * A comment names its block by the line it starts on (`at=`) and, optionally,
 * a passage of it (`quote=`, the first place the block's passage text has
 * those characters). The index gives each body line's innermost block, each
 * block's identity key (kind plus passage text, or source where it has none)
 * and its passage text, so the remap can find a block again by what it says
 * rather than only by where the save put it.
 */
import { ownTable, type PmdBlock, parseBody } from "./blocks.js";
import { pushAll } from "./push-all.js";

export interface IndexedBlock {
  start: number;
  kind: string;
  /** Kind plus passage text, or plus source for a block with no passage text. */
  key: string;
  /**
   * SPEC 2.4 passage text of a paragraph, heading or table (cells joined with
   * `\n`, which a quote never holds), or undefined: no quote can name a
   * passage of any other block.
   */
  text?: string;
  block: PmdBlock;
  /**
   * The child indexes, in the tree the editor is given, of the node this block
   * became. A block inside a raw `table` directive has the directive's.
   */
  path: number[];
  /** For a block inside a raw `table` directive: the directive's start line and this block's place in it. */
  raw?: { start: number; pos: number };
}

export interface BodyIndex {
  /** The body's top-level blocks. */
  blocks: PmdBlock[];
  /** The innermost block starting on each line. */
  starts: Map<number, IndexedBlock>;
  /** For each line inside a block, the start of the innermost block holding it. */
  owners: Map<number, number>;
  keyCount: Map<string, number>;
  byKey: Map<string, IndexedBlock>;
  /** A raw table directive's start line to its inner blocks, in order. */
  rawInner: Map<number, IndexedBlock[]>;
  /**
   * Blocks with passage text, each passage counted once: inside a raw table
   * directive its inner blocks count (a caption is a passage), except the
   * inner table, whose cells are the directive's own passage text.
   */
  passages: IndexedBlock[];
  lineCount: number;
}

/** The one definition of a block's passage text (SPEC 2.4). */
export function passageText(b: PmdBlock): string | undefined {
  if (b.kind !== "leaf") return undefined;
  if (b.cells !== undefined) return b.cells.join("\n");
  return b.text;
}

/** Every id the blocks declare, nested ones included. */
export function declaredIds(blocks: PmdBlock[]): string[] {
  const out: string[] = [];
  const visit = (own: PmdBlock[]) => {
    for (const b of own) {
      pushAll(out, b.ids ?? []);
      if (b.kind === "quote") visit(b.children);
      if (b.kind === "list") for (const it of b.items) visit(it.children);
    }
  };
  visit(blocks);
  return out;
}

function kindOf(b: PmdBlock): string {
  if (b.kind !== "leaf") return b.kind;
  return b.marker ? `marker-${b.marker}` : b.node.type;
}

function indexed(b: PmdBlock, path: number[], raw?: IndexedBlock["raw"]): IndexedBlock {
  const kind = kindOf(b);
  const text = passageText(b);
  const source = b.lines.map((l) => l.text).join("\n");
  // An image, form field or page reference reads as U+FFFC in passage text, so
  // two blocks holding different ones would share a key: those are keyed by
  // source, as is a block with no passage text.
  const byText = text !== undefined && text !== "" && !text.includes("\ufffc");
  const key = `${kind}\u0000${byText ? text : source}`;
  return { start: b.lines[0].abs, kind, key, text, block: b, path, raw };
}

/**
 * Link reference definitions are no block (SPEC 3.1): a comment whose `at`
 * names their first line, written when they read as the start of the
 * paragraph (or setext heading) under them, is on that block. Definitions
 * that make a paragraph on their own hold no block a comment can be on.
 */
function definesAbove(b: PmdBlock): boolean {
  return b.kind === "leaf" && b.heads === true;
}

function definitionsOnly(b: PmdBlock): boolean {
  return b.kind === "leaf" && b.definitions === true && b.heads !== true;
}

export function indexBody(body: string): BodyIndex {
  const { blocks } = parseBody(body);
  const ix: BodyIndex = {
    blocks,
    starts: new Map(),
    owners: new Map(),
    keyCount: new Map(),
    byKey: new Map(),
    rawInner: new Map(),
    passages: [],
    lineCount: body === "" ? 0 : body.split("\n").length,
  };
  const add = (b: PmdBlock, path: number[], raw?: IndexedBlock["raw"]): IndexedBlock => {
    const e = indexed(b, path, raw);
    ix.starts.set(e.start, e);
    // Children are added after their container, so the innermost block wins.
    for (const l of b.lines) ix.owners.set(l.abs, e.start);
    ix.keyCount.set(e.key, (ix.keyCount.get(e.key) ?? 0) + 1);
    ix.byKey.set(e.key, e);
    for (const d of deferred.splice(0)) {
      ix.starts.set(d.lines[0].abs, e);
      for (const l of d.lines) ix.owners.set(l.abs, e.start);
    }
    return e;
  };
  // Definitions written straight above a block, which `add` gives to it.
  const deferred: PmdBlock[] = [];
  type Raw = { start: number; list: IndexedBlock[]; own?: PmdBlock };
  const visit = (blocks: PmdBlock[], parent: number[], raw?: Raw) => {
    for (const [k, b] of blocks.entries()) {
      const path = raw ? parent : [...parent, k];
      if (definesAbove(b)) {
        deferred.push(b);
        continue;
      }
      if (definitionsOnly(b)) continue;
      const e = add(b, path, raw && { start: raw.start, pos: raw.list.length });
      if (raw) raw.list.push(e);
      // The directive's own table (its first) is its passage text already.
      if (e.text !== undefined && b !== raw?.own) ix.passages.push(e);
      if (b.kind === "quote") visit(b.children, path, raw);
      if (b.kind === "list") {
        b.items.forEach((it, n) => {
          visit(it.children, raw ? path : [...path, n], raw);
        });
      }
      if (b.kind === "leaf" && b.inner) {
        const list: IndexedBlock[] = [];
        ix.rawInner.set(e.start, list);
        visit(b.inner, path, { start: e.start, list, own: ownTable(b.inner) });
      }
    }
  };
  visit(blocks, []);
  return ix;
}

/** Occurrences of `quote` in a text, counted up to `cap`. */
function countIn(text: string, quote: string, cap: number): number {
  let n = 0;
  for (let i = text.indexOf(quote); i !== -1 && n < cap; i = text.indexOf(quote, i + 1)) n++;
  return n;
}

/**
 * The one block whose passage text holds `quote`, if the whole body holds it
 * exactly once; otherwise undefined.
 */
export function uniqueHolder(ix: BodyIndex, quote: string): IndexedBlock | undefined {
  let holder: IndexedBlock | undefined;
  let n = 0;
  for (const b of ix.passages) {
    const k = countIn(b.text as string, quote, 2 - n);
    if (k > 0) holder = b;
    n += k;
    if (n > 1) return undefined;
  }
  return n === 1 ? holder : undefined;
}

const WORD = /[\p{L}\p{N}]/u;

/** Do two characters join into one word, so an edit between them changes the quoted word? */
export function joins(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && WORD.test(a) && WORD.test(b);
}

/**
 * Where the quote at `i` in `t0` is in `t1` when the two share `p` characters
 * at the start and `s` at the end (not overlapping), or -1 if the edit
 * between touches it: it must lie wholly in the shared start or the shared
 * end, and an edit at its edge must not run into it mid-word ("12%" becoming
 * "112%").
 */
function mappedStart(t0: string, t1: string, quote: string, i: number, p: number, s: number) {
  const end = i + quote.length;
  // The edge is judged on both texts: a character added or removed next to it.
  if (end <= p) {
    const last = quote[quote.length - 1];
    const runsIn = joins(last, t1[end]) || joins(last, t0[end]);
    return end === p && runsIn ? -1 : i;
  }
  if (i >= t0.length - s) {
    const j = i + t1.length - t0.length;
    const runsIn = joins(t1[j - 1], quote[0]) || joins(t0[i - 1], quote[0]);
    return i === t0.length - s && runsIn ? -1 : j;
  }
  return -1;
}

/** Does any word character of the quote at `i` in `t` fall in [from, to)? */
function wordsIn(t: string, i: number, len: number, from: number, to: number): boolean {
  for (let x = Math.max(from, i); x < Math.min(to, i + len); x++) if (WORD.test(t[x])) return true;
  return false;
}

/** Is there a copy of `quote` in `t` starting in [from - len + 1, to), other than at `own`? */
function copyIn(t: string, quote: string, own: number, from: number, to: number): boolean {
  for (let x = t.indexOf(quote, Math.max(0, from - quote.length + 1)); x !== -1 && x < to; ) {
    if (x !== own) return true;
    x = t.indexOf(quote, x + 1);
  }
  return false;
}

/**
 * The lengths of the longest shared start (`p`) and shared end (`s`). Text
 * only added, all after the old text or all before it, is read as added
 * there (typed at the end, or a paragraph merged on), even where it could
 * also be read as typed inside, so the other end counts as unshared.
 */
function sharedEnds(t0: string, t1: string): { p: number; s: number } {
  const min = Math.min(t0.length, t1.length);
  let p = 0;
  while (p < min && t0[p] === t1[p]) p++;
  let s = 0;
  while (s < min && t0[t0.length - 1 - s] === t1[t1.length - 1 - s]) s++;
  if (t1.length > t0.length && p === t0.length) return { p, s: 0 };
  if (t1.length > t0.length && s === t0.length) return { p: 0, s };
  return { p, s };
}

/**
 * Does the passage `quote` names in `t0` (its first occurrence) survive in
 * `t1`, still as its first occurrence there? Linear, with no edit budget.
 *
 * The edit is placed after the longest shared start. Where the text alone
 * cannot say where it was (the shared start and end overlap: "cat sat. cat
 * ran." becoming "cat ran." deleted one of two places), any word of the quote
 * in that undecided stretch loses it. A copy of the quoted characters inside
 * the edited stretch (one typed or deleted beside it) makes which copy is
 * the passage a guess, so that loses it too. So does an edit on both sides
 * of it; the quote-led step can still find it when it is unique. Text only
 * added at one end is read as added there.
 */
export function quoteSurvives(t0: string, t1: string, quote: string): boolean {
  if (quote === "") return true;
  const i = t0.indexOf(quote);
  if (i === -1) return false;
  // Unchanged text: the passage is where it was.
  if (t0 === t1) return true;
  const min = Math.min(t0.length, t1.length);
  const { p, s } = sharedEnds(t0, t1);
  // Shared end once the shared start is taken, and shared start once the
  // shared end is: the edit may sit anywhere between the two readings.
  const sA = Math.min(s, min - p);
  const lo = Math.min(p, min - s);
  const j = mappedStart(t0, t1, quote, i, p, sA);
  if (j === -1 || t1.indexOf(quote) !== j) return false;
  const n = quote.length;
  if (wordsIn(t0, i, n, lo, p) || wordsIn(t0, i, n, t0.length - s, t0.length - sA)) return false;
  return !copyIn(t0, quote, i, lo, t0.length - sA) && !copyIn(t1, quote, j, lo, t1.length - sA);
}
