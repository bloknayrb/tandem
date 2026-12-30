/**
 * Y.Doc position primitives shared by the server and the client.
 *
 * FIRST RUNTIME Y.DOC LOGIC IN `src/shared/`. Everything else here is types or
 * pure string math, so this file establishes a precedent and needs its boundary
 * stated rather than assumed.
 *
 * THREE-IMPORT CEILING — `yjs`, `./types.js`, `../offsets.js`, and nothing else,
 * ever. That ceiling is the only thing keeping `node:path` and the remark
 * pipeline out of the browser bundle. These six functions have a pure-Yjs
 * dependency closure, but four of them used to live in
 * `src/server/mcp/document-model.ts`, a 700-line module that imports `node:path`
 * and `saveMarkdown` at module level. Neither import is in the closure, but a
 * client bundle cannot reach past them — which is why this is a leaf extraction
 * rather than the file move it looks like.
 * `tests/shared/ydoc-import-ceiling.test.ts` enforces the ceiling, because
 * `biome.json` disables the linter entirely and there is no `no-restricted-imports`
 * rule to lean on. A ceiling kept by convention is not kept.
 *
 * The server keeps everything needing more than that: `relPosToFlatOffset`,
 * `collectXmlTexts`, `extractText`, `validateRange`, `anchoredRange`,
 * `refreshRange`, and every mutation helper. The client needs neither Y-to-flat
 * (it goes Y-to-PM via `relRangeToPmPositions`) nor any mutation.
 *
 * NOT re-exported from `./index.js`, deliberately: that barrel is `yjs`-free
 * today and imported for types by both sides, so routing runtime Y logic through
 * it would make every consumer pull `yjs` in invisibly.
 */

import * as Y from "yjs";
import { headingPrefixLength as sharedHeadingPrefixLength } from "../offsets.js";
import type {
  ElementPosition,
  FlatOffset,
  RelativeRange,
  SerializedRelPos,
  TextblockPosition,
} from "./types.js";
import { toSerializedRelPos } from "./types.js";

/**
 * True when a node is a sibling `hardBreak` inline-leaf element — the only inline
 * leaf a textblock holds. It occupies exactly 1 flat char and REPLACES the
 * between-block separator (matches the client, which counts every hardBreak as 1;
 * `src/client/positions.ts`). Container children (list items, table cells) instead
 * get a FLAT_SEPARATOR between siblings.
 */
export function isHardBreakElement(node: unknown): boolean {
  return node instanceof Y.XmlElement && node.nodeName === "hardBreak";
}

/**
 * A fragment's or element's children as a plain array.
 *
 * `for (let i = 0; i < el.length; i++) el.get(i)` used to be the idiom across
 * this codebase, and on a parent with many children it is QUADRATIC. Yjs
 * gives `AbstractType._searchMarker` a value only for `YArray` and `YText`
 * (and so `YXmlText`, which extends it); `YXmlFragment` and `YXmlElement` leave
 * it null, so `typeListGet` has no marker to jump from and rescans
 * `_start` → `right` on every single call. A markdown list is exactly the
 * structure that puts thousands of children under one parent, and a document
 * body puts every top-level block under one fragment. Measured on
 * `resolveToTextblock` at the last item of a list: 5.6 ms → 1.2 ms at 1000
 * items, 431 ms → 4.9 ms at 10 000 (the 5.2x cost for 2x the input is the
 * quadratic signature). #2610 and #2624 converted the server and shared walks;
 * the index each one reports is still the `toArray()` index, which is the
 * index `get`/`delete` take.
 *
 * `toArray()` walks the child list once. On a DETACHED type it calls
 * `warnPrematureAccess` once (the #1664 console-warn storm came from a loop of
 * such reads); the index loop below warns more, on every `length` and `get`,
 * and both read `_start`, which a detached element leaves empty. Every caller
 * here runs on an attached document; the fallback only keeps the old shape for
 * one that does not.
 *
 * `Y.XmlElement extends Y.XmlFragment`, so the one parameter type takes both.
 */
export function childrenOf(parent: Y.XmlFragment): Array<Y.XmlElement | Y.XmlText> {
  if (parent.doc) return parent.toArray() as Array<Y.XmlElement | Y.XmlText>;
  const out: Array<Y.XmlElement | Y.XmlText> = [];
  for (let i = 0; i < parent.length; i++) {
    out.push(parent.get(i) as Y.XmlElement | Y.XmlText);
  }
  return out;
}

/**
 * Compute the flat text length of a Y.XmlElement without building the string.
 * Uses the same one-character separator invariant as getElementText().
 */
export function getElementTextLength(element: Y.XmlElement): number {
  let len = 0;
  let hasPriorContent = false;
  for (const child of childrenOf(element)) {
    if (child instanceof Y.XmlText) {
      len += child.length;
      hasPriorContent = true;
    } else if (child instanceof Y.XmlElement) {
      if (isHardBreakElement(child)) {
        len += 1; // inline-leaf: exactly 1, replaces the separator (see getElementText)
      } else {
        if (hasPriorContent) len += 1;
        len += getElementTextLength(child);
      }
      hasPriorContent = true;
    }
  }
  return len;
}

/**
 * Find the Y.XmlText that contains a given flat text offset within a Y.XmlElement.
 * Returns the XmlText and the offset within it, or null if the offset falls on a
 * separator character or cannot be resolved.
 */
export function findXmlTextAtOffset(
  element: Y.XmlElement,
  textOffset: number,
): { xmlText: Y.XmlText; offsetInXmlText: number } | null {
  let accumulated = 0;
  let hasPriorContent = false;
  const children = childrenOf(element);
  for (const child of children) {
    if (child instanceof Y.XmlText) {
      const len = child.length;
      if (accumulated + len > textOffset) {
        return { xmlText: child, offsetInXmlText: textOffset - accumulated };
      }
      accumulated += len;
      hasPriorContent = true;
    } else if (child instanceof Y.XmlElement) {
      if (isHardBreakElement(child)) {
        // Inline-leaf break: 1 flat char, unaddressable like a separator. An offset
        // landing ON it returns null so the caller's assoc fallback re-anchors.
        if (textOffset === accumulated) return null;
        accumulated += 1;
        hasPriorContent = true;
      } else {
        if (hasPriorContent) {
          if (textOffset === accumulated) {
            // Offset lands ON the separator — return null (between-element gap)
            return null;
          }
          accumulated += 1;
        }
        const childTextLen = getElementTextLength(child);
        if (accumulated + childTextLen > textOffset) {
          return findXmlTextAtOffset(child, textOffset - accumulated);
        }
        accumulated += childTextLen;
        hasPriorContent = true;
      }
    }
  }
  // Handle end-of-element: offset equals total length
  if (textOffset === accumulated) {
    // Walk backwards to find the last XmlText
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child instanceof Y.XmlText) {
        return { xmlText: child, offsetInXmlText: child.length };
      } else if (child instanceof Y.XmlElement) {
        return findXmlTextAtOffset(child, getElementTextLength(child));
      }
    }
  }
  return null;
}

/**
 * Get the heading prefix length for a Y.XmlElement.
 * Delegates to shared headingPrefixLength for the actual math.
 */
export function getHeadingPrefixLength(node: Y.XmlElement): number {
  if (node.nodeName === "heading") {
    const level = Number(node.getAttribute("level") ?? 1);
    return sharedHeadingPrefixLength(level);
  }
  return 0;
}

/**
 * The block types that own text directly and may be edited in place.
 *
 * The single home for these three names. `document-model.ts` re-exports this
 * rather than keeping its own literal: the set governs BOTH which nodes the
 * resolver descends into and which ones the block enumerator emits, so two
 * copies would let a future textblock type be added to one and not the other —
 * and a resolver silently refusing to descend into a node the enumerator
 * happily reports is invisible until an edit lands in the wrong place.
 */
export const TEXTBLOCK_NODES: ReadonlySet<string> = new Set(["paragraph", "heading", "codeBlock"]);

/** True for a node name in {@link TEXTBLOCK_NODES}. */
export function isTextblockName(name: string): boolean {
  return TEXTBLOCK_NODES.has(name);
}

/**
 * Descend into a container to find the textblock owning `offsetInElement`.
 *
 * Mirrors `collectElementFlat`'s separator contract exactly, and it has to:
 * a fourth independent walker over that contract is how the three existing ones
 * would drift. Sibling container children cost one FLAT_SEPARATOR between them
 * (the `hasPriorContent` gate); a `hardBreak` costs 1 and REPLACES the
 * separator; a nested heading contributes NO prefix.
 *
 * Returns the path suffix (child indices) and the offset within the textblock,
 * or null when the descent cannot land in one (an image-only list item, an
 * empty container).
 */
function descendToTextblock(
  element: Y.XmlElement,
  offsetInElement: number,
): { suffix: number[]; textOffset: number } | null {
  if (isTextblockName(element.nodeName)) {
    return { suffix: [], textOffset: offsetInElement };
  }

  let accumulated = 0;
  let hasPriorContent = false;
  let lastChild: { index: number; el: Y.XmlElement; len: number } | null = null;

  /** Resolve to the END of the last block child — the clamp both exits share. */
  const clampToLast = (): { suffix: number[]; textOffset: number } | null => {
    if (!lastChild) return null;
    const tail = descendToTextblock(lastChild.el, lastChild.len);
    return tail ? { suffix: [lastChild.index, ...tail.suffix], textOffset: tail.textOffset } : null;
  };

  const children = childrenOf(element);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child instanceof Y.XmlText) {
      // Inline text directly under a container (mixed content). Not a textblock,
      // but it occupies flat characters, so keep the accumulator honest.
      accumulated += child.length;
      hasPriorContent = true;
      continue;
    }
    if (!(child instanceof Y.XmlElement)) continue;
    if (isHardBreakElement(child)) {
      accumulated += 1;
      hasPriorContent = true;
      continue;
    }
    if (hasPriorContent) {
      if (accumulated === offsetInElement && lastChild) {
        // The offset sits ON the separator — resolve to the END of the block
        // before it, matching resolveToElement's own boundary behaviour. Must
        // return BEFORE the `accumulated += 1` below, or the recursive descent
        // would be handed a negative offset.
        return clampToLast();
      }
      accumulated += 1;
    }
    const childLen = getElementTextLength(child);
    if (accumulated + childLen >= offsetInElement) {
      const inner = descendToTextblock(child, offsetInElement - accumulated);
      if (inner) return { suffix: [i, ...inner.suffix], textOffset: inner.textOffset };
    }
    accumulated += childLen;
    hasPriorContent = true;
    lastChild = { index: i, el: child, len: childLen };
  }

  // Past the end: clamp to the last block child, as resolveToElement does.
  return clampToLast();
}

/**
 * Resolve a flat character offset to the TEXTBLOCK that owns it, at any depth.
 *
 * `resolveToElement` stops at the fragment's direct children, so every offset
 * inside a list resolves to the `bulletList` container — which is why
 * `tandem_edit` could not touch a list item and told callers to "edit a specific
 * paragraph or list item instead", advice no tool could follow.
 *
 * Returns null when the offset cannot land in a textblock at all (an empty
 * document, or a container holding only an image).
 */
export function resolveToTextblock(
  fragment: Y.XmlFragment,
  charOffset: FlatOffset,
): TextblockPosition | null {
  const resolved = resolveToElementNode(fragment, charOffset);
  if (!resolved) return null;
  const { position: top, node } = resolved;

  const inner = descendToTextblock(node, top.textOffset);
  if (!inner) return null;
  return {
    path: [top.elementIndex, ...inner.suffix],
    textOffset: inner.textOffset,
    clampedFromPrefix: top.clampedFromPrefix,
  };
}

/**
 * Walk a path, returning every element along it (root child first, leaf last).
 *
 * The ancestor chain is what callers need more often than the leaf: a list op
 * has to find the enclosing `listItem` AND the list holding it, and a collapse
 * has to delete from each ancestor in turn. Returning only the leaf pushed those
 * callers into re-walking the path themselves, which is how one path walk
 * became three.
 *
 * `Y.XmlElement extends Y.XmlFragment`, so one `Y.XmlFragment` binding accepts
 * the root and every element below it — no structural type, no cast.
 */
export function chainAtPath(fragment: Y.XmlFragment, path: number[]): Y.XmlElement[] | null {
  const chain: Y.XmlElement[] = [];
  let container: Y.XmlFragment = fragment;
  for (const index of path) {
    if (index < 0 || index >= container.length) return null;
    const child = container.get(index);
    if (!(child instanceof Y.XmlElement)) return null;
    chain.push(child);
    container = child;
  }
  return chain;
}

/** Walk a `TextblockPosition.path` back to the element it names. */
export function elementAtPath(fragment: Y.XmlFragment, path: number[]): Y.XmlElement | null {
  return chainAtPath(fragment, path)?.at(-1) ?? null;
}

/**
 * Resolve a flat character offset to a top-level Y.Doc element position.
 *
 * Kept top-level deliberately: the cross-element `tandem_edit` path needs
 * `fragment.delete` indices, and `relPosToFlatOffset` / `anchoredRange` /
 * `stampClaudeAuthorshipWholeDoc` all walk the fragment's direct children.
 * `resolveToTextblock` is the one to reach for when you need the block that
 * actually owns the text.
 */
export function resolveToElement(
  fragment: Y.XmlFragment,
  charOffset: FlatOffset,
): ElementPosition | null {
  return resolveToElementNode(fragment, charOffset)?.position ?? null;
}

/**
 * {@link resolveToElement}, also handing back the element it resolved to.
 *
 * The callers in this file need the node, and fetching it afterwards with
 * `fragment.get(elementIndex)` is an O(index) walk from `_start` (see
 * {@link childrenOf}) on every `anchoredRange` and `refreshRange` (#2624). The
 * walk already holds it, so it returns it.
 *
 * `elementIndex` is the raw `toArray()` index, non-element children included,
 * because callers feed it to `fragment.delete` and `chainAtPath`.
 */
function resolveToElementNode(
  fragment: Y.XmlFragment,
  charOffset: FlatOffset,
): { position: ElementPosition; node: Y.XmlElement } | null {
  let accumulated = 0;
  const children = childrenOf(fragment);

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);
    const textLen = getElementTextLength(node);
    const fullLen = prefixLen + textLen;

    if (accumulated + fullLen > charOffset) {
      const offsetInFull = charOffset - accumulated;
      const clampedFromPrefix = offsetInFull < prefixLen && prefixLen > 0;
      const textOffset = Math.max(0, offsetInFull - prefixLen);
      return { position: { elementIndex: i, textOffset, clampedFromPrefix }, node };
    }

    accumulated += fullLen;

    // Counted against ALL children, so a trailing non-element child (a
    // top-level Y.XmlText or Y.XmlHook) still earns the last element a
    // separator. The old index loop did the same through `fragment.length`.
    if (i < children.length - 1) {
      accumulated += 1; // \n separator
      if (accumulated > charOffset) {
        return {
          position: { elementIndex: i, textOffset: textLen, clampedFromPrefix: false },
          node,
        };
      }
    }
  }

  if (children.length > 0) {
    const lastNode = children[children.length - 1];
    if (lastNode instanceof Y.XmlElement) {
      return {
        position: {
          elementIndex: children.length - 1,
          textOffset: getElementTextLength(lastNode),
          clampedFromPrefix: false,
        },
        node: lastNode,
      };
    }
  }

  return null;
}

/**
 * True when `[from, to)` overlaps any top-level heading's markup prefix.
 *
 * The INTERIOR half of Critical Rule 6, carried by every caller that eventually
 * REWRITES the span: `validateRange`'s endpoint check (`clampedFromPrefix` on
 * either resolved end) cannot see a prefix that the range steps straight over,
 * so `tandem_edit(4, 13, "X")` on `"Para one\n## Head\nTail"` used to delete
 * the heading outright (#1766).
 *
 * That is `tandem_edit`, plus the SUGGESTION arm of the two annotation creators
 * — `YDocStore.anchorRange({purpose: "suggestion"})` and
 * `local-model/tools.ts`'s `"replacement"` kind. A stored `suggestedText` is a
 * deferred rewrite of the same flat span, so #1766's original "annotation
 * creation writes no text" reasoning held only for the plain-comment half. The
 * plain-comment arm still does NOT carry this term — a comment spanning a
 * section is legal, and "target the text content only" is advice its author
 * could not follow.
 *
 * Lives beside {@link resolveToElement} because it repeats that walk's flat
 * arithmetic, and a fifth independent copy of the separator contract is how the
 * existing four would drift. Two rules the loop shape encodes, both silent when
 * broken:
 *   - each element contributes `getHeadingPrefixLength + getElementTextLength`;
 *   - a non-`Y.XmlElement` child `continue`s BEFORE the separator is added, so
 *     it consumes nothing. `extractTextWithBreaks` states the same rule as "one
 *     separator between *emitted* elements". A walker that counts one for it
 *     puts every later block start one unit high.
 *
 * Top-level only, which is complete: a nested heading contributes no prefix
 * (`resolveToTextblock`'s contract), so descending would find nothing and would
 * need a fifth copy of the arithmetic to do it.
 *
 * Returns a boolean, not the offending heading — no caller needs to name which
 * one, and returning a position would invite a message that does.
 */
export function rangeOverlapsHeadingPrefix(
  fragment: Y.XmlFragment,
  from: FlatOffset,
  to: FlatOffset,
): boolean {
  let accumulated = 0;
  const children = childrenOf(fragment);

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);
    // Half-open overlap against the prefix span [blockStart, blockStart+prefixLen).
    if (prefixLen > 0 && accumulated < to && accumulated + prefixLen > from) return true;

    accumulated += prefixLen + getElementTextLength(node);

    if (i < children.length - 1) accumulated += 1; // \n separator
  }

  return false;
}

/**
 * Convert a flat text offset to a JSON-serialized Yjs RelativePosition.
 * Returns null if the offset falls in a heading prefix or can't be resolved.
 *
 * Sole mint of `SerializedRelPos` from an offset. {@link mintAgain} is the one
 * other place that builds the wire shape, and only from an anchor minted here.
 * Readers (`relPosToFlatOffset` here + `relRangeToPmPositions` in
 * `src/client/positions.ts`) must tolerate `Y.createRelativePositionFromJSON`
 * throwing on stale items after `reloadFromDisk` replaces the Y.Doc content;
 * see `docs/lessons-learned.md` "Dead CRDT RelativePositions Must Be Stripped,
 * Not Preserved" for why the throw is expected rather than a bug.
 */
export function flatOffsetToRelPos(
  doc: Y.Doc,
  offset: FlatOffset,
  assoc: 0 | -1,
): SerializedRelPos | null {
  const fragment = doc.getXmlFragment("default");
  const resolved = resolveToElementNode(fragment, offset);
  if (!resolved || resolved.position.clampedFromPrefix) return null;
  return elementOffsetToRelPos(resolved.node, resolved.position.textOffset, assoc);
}

/**
 * The element-local half of {@link flatOffsetToRelPos}: mint a RelativePosition
 * for `textOffset` within top-level `node`'s POST-PREFIX text.
 *
 * Split out (#2624) for a caller that already holds the element and its offset,
 * `stampClaudeAuthorshipWholeDoc`, which walks every top-level block and used to
 * resolve each block's two endpoints from the top of the fragment again, a
 * Θ(blocks²) open. It is still the one mint: `flatOffsetToRelPos` delegates
 * here after resolving, so the #2001 separator rule below has one home.
 */
export function elementOffsetToRelPos(
  node: Y.XmlElement,
  textOffset: number,
  assoc: 0 | -1,
): SerializedRelPos | null {
  let found = findXmlTextAtOffset(node, textOffset);
  // The offset lands exactly on an intra-element separator — a hardBreak, or the
  // gap between nested block children — which no Y.XmlText stores. Both assocs
  // anchor at the END of the XmlText that precedes it (#2001): if offset k finds
  // nothing and k-1 lies inside an XmlText, that XmlText ends exactly at k, so
  // the anchor resolves back to k. This is the rule a top-level separator already
  // follows (`resolveToElement` hands it over as end-of-block). The old assoc-0
  // arm retried at k+1 instead, minting an anchor one character to the right
  // that a no-edit `refreshRange` then reported — and persisted — as `updated`.
  // Where k-1 is not inside an XmlText either (the separator after an empty
  // block, a hardBreak at block start, two hardBreaks in a row) both assocs
  // refuse, so the caller keeps the exact flat offset rather than a shifted one.
  if (!found && textOffset > 0) {
    const before = findXmlTextAtOffset(node, textOffset - 1);
    if (before) found = { xmlText: before.xmlText, offsetInXmlText: before.xmlText.length };
  }
  if (!found) return null;
  const rpos = Y.createRelativePositionFromTypeIndex(found.xmlText, found.offsetInXmlText, assoc);
  return toSerializedRelPos(Y.relativePositionToJSON(rpos));
}

// ---------------------------------------------------------------------------
// Range minting
// ---------------------------------------------------------------------------

/**
 * Mint both endpoints of a CRDT-anchored range from flat offsets.
 *
 * `from` sticks right (assoc 0) so text inserted at the start stays outside;
 * `to` sticks left (assoc -1) so text appended at the end stays outside.
 *
 * INTENDED to become the sole assembler of a `RelativeRange` — it is not one
 * yet, and saying so plainly matters more than the aspiration. The three
 * existing sites (`anchoredRange` and both `refreshRange` re-assembly branches
 * in `src/server/positions.ts`) still spell the pair out by hand; collapsing
 * them is deliberately a separate change, because it touches the riskiest
 * server path and because `anchoredRange` cannot be collapsed mechanically: it
 * re-resolves both endpoints on failure and logs only when NEITHER was clamped
 * by a heading prefix, distinguishing "should have anchored and didn't" from
 * "correctly declined". A helper that just returns null erases that, so porting
 * the diagnostic is a precondition, not a detail. Verified consistent: all three
 * sites do use this same assoc pair today, as does `anchorWholeBlock` below.
 *
 * The first consumer is the client-side mint in #1471.
 *
 * All-or-nothing, and that is a real constraint rather than tidiness: an
 * endpoint can refuse where its partner mints — a heading prefix, an empty
 * block's separator, a hardBreak at block start (the two assocs refuse in the
 * SAME places since #2001, but `from` and `to` are different offsets). A range
 * touching any of them has to degrade as a whole; a caller must never end up
 * holding one anchored endpoint and one raw offset.
 * `tests/client/flat-offset-correspondence.test.ts` pins the refusal set.
 *
 * Never throws — a null return means the caller falls back to flat offsets.
 * The catch is defensive rather than load-bearing: `flatOffsetToRelPos` returns
 * null for every failure it currently has, and the throw-prone Yjs call
 * (`createRelativePositionFromJSON`, which is documented as throwing on stale
 * items after `reloadFromDisk`) is on the READ path, not this one. Kept because
 * a keystroke handler must not be the place that discovers otherwise.
 */
export function anchorFlatRange(
  doc: Y.Doc,
  from: FlatOffset,
  to: FlatOffset,
): RelativeRange | null {
  try {
    const fromRel = flatOffsetToRelPos(doc, from, 0);
    const toRel = flatOffsetToRelPos(doc, to, -1);
    return fromRel && toRel ? { fromRel, toRel } : null;
  } catch {
    return null;
  }
}

/**
 * `rel` minted again where it now points. An undo gives deleted text back as new
 * items, and only the tab that undid it can follow an old anchor into them. Minted
 * again it resolves everywhere, without `anchorFlatRange`'s two walks from the top
 * of the document. Only for an anchor the caller has found to hold its text.
 */
export function mintAgain(doc: Y.Doc, rel: RelativeRange): RelativeRange | null {
  const end = (json: SerializedRelPos): SerializedRelPos | null => {
    const at = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(json),
      doc,
    );
    if (!at) return null;
    const rpos = Y.createRelativePositionFromTypeIndex(at.type, at.index, at.assoc);
    return toSerializedRelPos(Y.relativePositionToJSON(rpos));
  };
  try {
    const fromRel = end(rel.fromRel);
    const toRel = end(rel.toRel);
    return fromRel && toRel ? { fromRel, toRel } : null;
  } catch {
    return null;
  }
}

/**
 * `anchorFlatRange`'s mint (same assoc pair, same all-or-nothing rule) for the
 * whole text of a block already in hand, so a caller walking the body does not
 * re-resolve each endpoint from the top of the fragment. Used by the authorship
 * stamp (`src/server/mcp/authorship-stamp.ts`, #2624): resolving per block was
 * Θ(blocks²) on open.
 */
export function anchorWholeBlock(node: Y.XmlElement, textLen: number): RelativeRange | null {
  const fromRel = elementOffsetToRelPos(node, 0, 0);
  const toRel = elementOffsetToRelPos(node, textLen, -1);
  return fromRel && toRel ? { fromRel, toRel } : null;
}
