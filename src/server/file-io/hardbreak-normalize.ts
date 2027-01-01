import * as Y from "yjs";
import { insertDeltaSegments } from "../mcp/delta-segments.js";
import { isHardBreakElement } from "../mcp/document-model.js";

/**
 * Rewrite every `hardBreak` embed that lives INSIDE a Y.XmlText into a standalone
 * sibling `Y.XmlElement("hardBreak")` child of the block, splitting the surrounding
 * text into separate Y.XmlText siblings.
 *
 * Why: the importer (`mdast-ydoc.ts`) creates a hard break as
 * `xmlText.insertEmbed(len, new Y.XmlElement("hardBreak"))`. y-prosemirror's
 * `createTextNodesFromYText` has no branch for embed inserts — it feeds the embed
 * into `schema.text(...)`, which stringifies the Y.XmlElement (lowercased) to the
 * literal text `<hardbreak></hardbreak>`. y-prosemirror only renders a hardBreak as
 * a standalone sibling element (the shape user-typed Shift+Enter produces). This
 * pass converts the imported (embed) shape into that sibling shape.
 *
 * Flat text and flat length are byte-invariant: an inline-leaf `hardBreak` sibling
 * contributes exactly one `\n` (see `getElementText`/`getElementTextLength` in
 * `mcp/document-model.ts`), the same single `\n` the embed produced.
 *
 * MUST run inside the caller's origin-tagged transaction (`withInternal` /
 * `withReload` / `withMcp`) — it performs Y.Doc structural writes. Pass the freshly
 * attached top-level elements (NOT the whole fragment) so `appendMdast` only touches
 * newly inserted content and existing offsets stay put.
 */
export function normalizeHardBreaks(elements: Iterable<Y.XmlElement>): void {
  for (const element of elements) {
    normalizeElement(element);
  }
}

type DeltaOp = { insert: string | object; attributes?: Record<string, unknown> };
type Piece = { kind: "text"; segments: DeltaOp[] } | { kind: "break" };
type Child = Y.XmlElement | Y.XmlText;
/** Every child type a Y.XmlElement can hold: a `Y.XmlHook` is a `Y.Map`. */
type AnyChild = Child | Y.XmlHook;

/**
 * The child held by `item`, or by the first undeleted item after it. Read from the
 * item, not from `nextSibling`: only `Y.XmlElement`/`Y.XmlText` define that getter,
 * so a `Y.XmlHook` child would answer `undefined` and end the walk in a throw.
 */
function liveChildFrom(item: Y.Item | null): AnyChild | null {
  let it = item;
  while (it !== null && it.deleted) it = it.right;
  return it === null ? null : ((it.content as Y.ContentType).type as AnyChild);
}

/**
 * Recurse into container children (blockquote/listItem/tableCell/...) and rewrite
 * hardBreak embeds found in any direct Y.XmlText child, in place.
 *
 * Walks the child items (`_start`/`right`, skipping deleted ones) and inserts with
 * `insertAfter`, never by index (#2610). `Y.XmlElement` keeps no search marker, so
 * `get(i)` and `insert(i, …)` each walk the child list from its start: the old index
 * loop was Θ(n²) in a container with n children (a long list, a long blockquote) and
 * in a paragraph with n hard breaks. `insertAfter(prev, …)` is the same operation as
 * `insert(i, …)` — that walk stops at the (i−1)th undeleted item and inserts after
 * it, which is `prev` — so the Y.Doc update is byte-identical, pinned by
 * `tests/server/file-io/populate-equivalence.test.ts`. `prev` is never a deleted
 * item: it is either a child the walk kept or a node this pass just inserted. A
 * child that is neither element nor text (a `Y.XmlHook`) is skipped, as before.
 */
function normalizeElement(element: Y.XmlElement): void {
  let i = 0;
  let prev: AnyChild | null = null;
  let child = liveChildFrom(element._start);
  while (child !== null) {
    // Read before mutating: the pieces go in after `prev`, ahead of this item.
    const next = liveChildFrom(child._item?.right ?? null);
    let last: AnyChild = child;
    if (child instanceof Y.XmlText) {
      const delta = child.toDelta() as DeltaOp[];
      if (delta.some((op) => isHardBreakElement(op.insert))) {
        const pieces = splitDeltaOnHardBreak(delta);
        last = replaceWithPieces(element, i, prev, pieces);
        i += pieces.length - 1;
      }
    } else if (child instanceof Y.XmlElement) {
      normalizeElement(child); // containers AND textblocks; codeBlock has no breaks
    }
    prev = last;
    i += 1;
    child = next;
  }
}

/** Replace the Y.XmlText at `index` (right after `prev`) with `pieces`; returns the last one. */
function replaceWithPieces(
  element: Y.XmlElement,
  index: number,
  prev: AnyChild | null,
  pieces: Piece[],
): AnyChild {
  // An O(index) walk: Yjs has no public delete by reference. Usually cheap, since
  // Y.XmlText children sit in textblocks, but a container can hold direct text
  // too (a blockquote, list or table cell written that way),
  // and there a run of many replaced children is quadratic. A stated residual
  // of #2624: bounded by the number of direct Y.XmlText children holding a break
  // in ONE element, which only a hand-built container reaches; the plaintext
  // flatten, which runs over the whole body, avoids the indexed delete instead.
  element.delete(index, 1);
  // The casts below only satisfy the declared type: Yjs takes any child type as an
  // `insertAfter` reference (it reads `ref._item`), a `Y.XmlHook` included.
  let last: AnyChild | null = prev;
  for (const piece of pieces) {
    if (piece.kind === "break") {
      const hardBreak = new Y.XmlElement("hardBreak");
      element.insertAfter(last as Child | null, [hardBreak]);
      last = hardBreak;
    } else {
      const text = new Y.XmlText();
      element.insertAfter(last as Child | null, [text]); // ATTACH before populating (ordering gotcha)
      insertDeltaSegments(text, piece.segments);
      last = text;
    }
  }
  // `splitDeltaOnHardBreak` always yields at least one piece.
  return last as AnyChild;
}

/**
 * Split a delta into text/break pieces. ALWAYS flush a (possibly empty) text piece
 * around every break — the empty text piece before a leading break preserves an
 * empty leading Y.XmlText, which keeps `getElementTextLength` byte-identical to the
 * embed representation for a paragraph-leading break.
 */
function splitDeltaOnHardBreak(delta: DeltaOp[]): Piece[] {
  const pieces: Piece[] = [];
  let current: DeltaOp[] = [];
  const flush = () => {
    pieces.push({ kind: "text", segments: current });
    current = [];
  };
  for (const op of delta) {
    if (isHardBreakElement(op.insert)) {
      flush();
      pieces.push({ kind: "break" });
    } else {
      current.push(op);
    }
  }
  flush();
  return pieces;
}
