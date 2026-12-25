/**
 * Which disk block each block of an edited container replaces, for the save
 * (save.ts). A block paired with a disk block is
 * copied when unchanged, or written afresh keeping that block's first line as
 * its origin, so comments on it follow it. Pairing the wrong two would move
 * comments onto the wrong text, so it is conservative: an unchanged run by
 * diff, a changed group by kind and text similarity, a moved block by key.
 */
import { diffArrays } from "diff";
import type { RootContent } from "mdast";
import type { PmdBlock } from "./blocks.js";
import { keyOf } from "./canon.js";

/** Edit budget for one sibling diff; past it, only the ends are matched. */
const DIFF_BUDGET = 2000;

export type Mode = "preserve" | "spaced" | "rewrite";

export interface Entry {
  node: RootContent;
  disk?: PmdBlock;
  diskCanon?: RootContent;
  diskIndex?: number;
  matched: boolean;
  /** Paired by kind alone with unrelated text: keeps no origin (`strayOrigin`). */
  noOrigin?: boolean;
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
  return textSimilarity(plainText(a), plainText(b));
}

/** Dice similarity of two texts' character bigrams, 0 to 1. */
export function textSimilarity(ta: string, tb: string): number {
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
/**
 * A lone same-kind replacement still needs this much text in common to keep
 * its origin: a paragraph retyped in place keeps its comments, an unrelated
 * one does not (it still takes the deleted one's place in the layout).
 */
export const PAIR_MIN_SAME_KIND = 0.2;

/**
 * Is this pairing by kind alone, a leaf whose text has nothing left of the
 * disk block's? It keeps the layout, but not the first line as origin, so
 * comments on the deleted text do not move onto unrelated text. A quote or a
 * list is the same container whatever it now holds.
 */
function strayOrigin(diskCanon: RootContent, node: RootContent): boolean {
  if (node.type === "blockquote" || node.type === "list") return false;
  return similarity(diskCanon, node) < PAIR_MIN_SAME_KIND;
}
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
  // do not move onto it (and see `strayOrigin` for one of the same kind).
  if (removed.length === 1 && added.length === 1) {
    const [di, ni] = [removed[0], added[0]];
    const alike =
      sameType(di, ni) || similarity(p.diskCanon[di], p.newNodes[ni]) >= PAIR_MIN_SIMILARITY;
    return [alike ? di : undefined];
  }
  if (removed.length * added.length <= PAIR_BUDGET) return bestPairs(removed, added, p, sameType);
  // Past the budget each added block looks only a few removed blocks ahead of
  // the last pair, which still pairs a run of blocks edited in place (a
  // replace-all) one for one, in linear time.
  let from = 0;
  return added.map((ni) => {
    let best: number | undefined;
    let bestScore = PAIR_MIN_SIMILARITY;
    for (let k = from; k < Math.min(removed.length, from + PAIR_WINDOW); k++) {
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

/**
 * Within the budget, the most alike pairs are taken first, keeping order (no
 * two pairs cross), so a block edited in place is not lost to an unrelated
 * block pasted before it that happens to share some words (a copy of
 * another paragraph, say). Ties go to the earliest blocks.
 *
 * Not the order-keeping set with the highest TOTAL similarity: two weak pairs
 * outscore one near-identical pair, so deleting a paragraph, lightly editing
 * the next and typing a new one after it would hand the deleted paragraph's
 * comments to the edited one. The price is the reverse case, a new block more
 * like one old block than its own edited successor is: there the strongest
 * pair wins and the other block's comments become whole-document, which loses
 * an anchor but never puts a comment on the wrong text.
 */
function bestPairs(
  removed: number[],
  added: number[],
  p: Pairing,
  sameType: (di: number, ni: number) => boolean,
): (number | undefined)[] {
  const cands: { k: number; j: number; score: number }[] = [];
  removed.forEach((di, k) => {
    added.forEach((ni, j) => {
      if (!sameType(di, ni)) return;
      const score = similarity(p.diskCanon[di], p.newNodes[ni]);
      if (score >= PAIR_MIN_SIMILARITY) cands.push({ k, j, score });
    });
  });
  cands.sort((x, y) => y.score - x.score || x.k - y.k || x.j - y.j);
  const out: (number | undefined)[] = added.map(() => undefined);
  const taken: { k: number; j: number }[] = [];
  for (const c of cands) {
    const clash = taken.some((t) => t.k === c.k || t.j === c.j || t.k < c.k !== t.j < c.j);
    if (clash) continue;
    taken.push(c);
    out[c.j] = removed[c.k];
  }
  return out;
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
            noOrigin: strayOrigin(ctxt.diskCanon[di], node),
          },
    );
  });
}

export interface Pairing {
  disk: PmdBlock[];
  diskCanon: RootContent[];
  newNodes: RootContent[];
}

/** Bounded diff; null when the budget is exceeded. */
function diffKeys(a: string[], b: string[]) {
  return diffArrays(a, b, { maxEditLength: DIFF_BUDGET }) ?? null;
}

/** The lengths of the common prefix and suffix: also the fallback when the diff is over budget. */
export function trimEnds(a: string[], b: string[]): { prefix: number; suffix: number } {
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

/**
 * A block moved unchanged (deleted in one place, added in another) is that
 * block, so comments on it follow it: an unpaired new block pairs with an
 * unpaired disk block of the same key when each is the only one of its key.
 * It is written afresh at its new place, keeping its first line as origin.
 * Linear: one pass over each side, by key.
 */
function pairMoved(p: Pairing, diskKeys: string[], entries: Entry[]): Entry[] {
  const used = new Set(entries.flatMap((e) => (e.diskIndex === undefined ? [] : [e.diskIndex])));
  const spare = new Map<string, number[]>();
  diskKeys.forEach((key, di) => {
    // A directive's marker line is structure, not text a comment is on: a
    // closer gone from its place is deleted (and put back), not moved.
    // (A list item viewed as a block carries its list marker in `marker` too.)
    const b = p.disk[di];
    const directive = b.kind === "leaf" && ["open", "close", "leaf"].includes(b.marker ?? "");
    if (used.has(di) || directive) return;
    const list = spare.get(key) ?? [];
    list.push(di);
    spare.set(key, list);
  });
  const loose = new Map<string, number>();
  for (const e of entries) {
    if (e.disk === undefined) {
      const key = keyOf(e.node);
      loose.set(key, (loose.get(key) ?? 0) + 1);
    }
  }
  return entries.map((e) => {
    if (e.disk !== undefined) return e;
    const key = keyOf(e.node);
    const di = spare.get(key);
    if (di?.length !== 1 || loose.get(key) !== 1) return e;
    return { ...e, disk: p.disk[di[0]], diskCanon: p.diskCanon[di[0]], diskIndex: di[0] };
  });
}

export function pairSiblings(p: Pairing, mode: Mode): Entry[] {
  if (p.disk.length !== p.diskCanon.length) {
    return p.newNodes.map((node) => ({ node, matched: false }));
  }
  const a = p.diskCanon.map(keyOf);
  const b = p.newNodes.map(keyOf);
  const changes = diffKeys(a, b);
  const entries = pairMoved(p, a, changes ? entriesFromDiff(p, changes) : entriesFromTrim(p, a, b));
  // Rewrite mode writes every block afresh but keeps the pairing, so each
  // block's first line still records where it came from (comment anchors).
  return mode === "rewrite" ? entries.map((e) => ({ ...e, matched: false })) : entries;
}
