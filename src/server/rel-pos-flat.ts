/**
 * Serialized Yjs RelativePosition → flat text offset: one at a time by walking
 * the body, or many against one unchanged body through a per-batch index.
 *
 * Its own module because `positions.ts` sits at its size ceiling and
 * `src/shared/positions/ydoc.ts` may not import `collectXmlTexts`.
 */

import * as Y from "yjs";
import type { FlatOffset, SerializedRelPos } from "../shared/positions/index.js";
import { toFlatOffset } from "../shared/positions/index.js";
import {
  childrenOf,
  getElementTextLength,
  getHeadingPrefixLength,
} from "../shared/positions/ydoc.js";
import { collectXmlTexts } from "./mcp/document-model.js";

/**
 * Where each body `Y.XmlText` starts in the flat text: the same sum
 * `relPosToFlatOffset`'s walk reaches at that text (blocks before it with their
 * separators, the block's heading prefix, the text's offset inside the block).
 *
 * A lookup in it answers exactly what the walk answers, because a Yjs type has
 * one parent, so the walk's "first match" is the only match, and a type the
 * walk never reaches (a top-level `XmlText`, an element, one outside the body,
 * a deleted one) is not a key here either.
 *
 * It describes the body AS IT IS when built. A holder may use it only while
 * nothing writes the body: see `flatStartIndexGetter`.
 */
export type FlatStartIndex = ReadonlyMap<object, number>;

/** One walk of the body. Costs about what one `relPosToFlatOffset` to the last block costs. */
export function buildFlatStartIndex(doc: Y.Doc): FlatStartIndex {
  const index = new Map<object, number>();
  const children = childrenOf(doc.getXmlFragment("default"));
  let accumulated = 0;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (!(node instanceof Y.XmlElement)) continue;
    const prefixLen = getHeadingPrefixLength(node);
    for (const { xmlText, offsetFromStart } of collectXmlTexts(node)) {
      index.set(xmlText, accumulated + prefixLen + offsetFromStart);
    }
    accumulated += prefixLen + getElementTextLength(node);
    if (i < children.length - 1) accumulated += 1;
  }
  return index;
}

/**
 * A getter that builds the index on first use and keeps it, for a loop that
 * resolves many anchors against ONE unchanged body (measured on a 5 MB document
 * with 300 comments: 3.2 s of walks became one). **Create it where the loop
 * starts and drop it where the loop ends.** Nothing invalidates it, so holding
 * one across a body write answers with offsets from before the write.
 *
 * Answers `null`, for the rest of the pass, when the body cannot be indexed
 * (a block the walk helpers throw on). The caller then walks per anchor as it
 * did before there was an index: a walk that reaches the bad block still
 * throws, but a pass whose anchors all sit before it succeeds, as it used to.
 */
export function flatStartIndexGetter(doc: Y.Doc): () => FlatStartIndex | null {
  let index: FlatStartIndex | null | undefined;
  return () => {
    if (index === undefined) {
      try {
        index = buildFlatStartIndex(doc);
      } catch (err) {
        console.error("[positions] flat start index could not be built; walking per anchor:", err);
        index = null;
      }
    }
    return index;
  };
}

/**
 * Resolve a JSON-serialized Yjs RelativePosition back to a flat text offset.
 * Returns null if the referenced content was deleted.
 *
 * `getIndex` is for a batch over one unchanged body (`flatStartIndexGetter`):
 * with it the answer comes from a lookup, and is the same answer. It is asked
 * for only once the position has resolved, so a batch of nothing but
 * unresolvable anchors builds none.
 */
export function relPosToFlatOffset(
  doc: Y.Doc,
  relPosJson: SerializedRelPos,
  getIndex?: () => FlatStartIndex | null,
): FlatOffset | null {
  let absPos;
  try {
    const rpos = Y.createRelativePositionFromJSON(relPosJson);
    absPos = Y.createAbsolutePositionFromRelativePosition(rpos, doc);
  } catch (err) {
    if (!(err instanceof TypeError) && !(err instanceof SyntaxError)) {
      console.error("[positions] relPosToFlatOffset: unexpected error resolving relRange:", err);
    }
    return null;
  }
  if (!absPos) return null;

  const index = getIndex?.();
  if (index) {
    const start = index.get(absPos.type);
    if (start !== undefined) return toFlatOffset(start + absPos.index);
    console.error(
      "[positions] relPosToFlatOffset: absPos resolved but no matching XmlText found in traversal",
    );
    return null;
  }

  // `childrenOf`, not `fragment.get(i)`: with no search marker on the body fragment an
  // index loop was Θ(blocks²) per annotation (#2624). This walk is O(blocks) per call;
  // a caller resolving many anchors passes `getIndex` instead.
  const children = childrenOf(doc.getXmlFragment("default"));
  let accumulated = 0;

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (!(node instanceof Y.XmlElement)) continue;

    const prefixLen = getHeadingPrefixLength(node);

    const xmlTexts = collectXmlTexts(node);
    for (const { xmlText, offsetFromStart } of xmlTexts) {
      if (xmlText === absPos.type) {
        return toFlatOffset(accumulated + prefixLen + offsetFromStart + absPos.index);
      }
    }

    accumulated += prefixLen + getElementTextLength(node);
    if (i < children.length - 1) {
      accumulated += 1;
    }
  }

  console.error(
    "[positions] relPosToFlatOffset: absPos resolved but no matching XmlText found in traversal",
  );
  return null;
}
