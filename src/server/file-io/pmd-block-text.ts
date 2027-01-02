/**
 * The editor's blocks as the run matcher needs them (ADR-063 rule 3), top
 * level and inside lists and quotes: each block's kind and emptiness, and for
 * paragraphs and headings their text and digest (`shared/pmd/block-digest.ts`). Read from the server's
 * Y.Doc in the same synchronous step as the live merge's `yDocToMdast`, so
 * the runs are matched against the text that was laid out.
 *
 * Reads only: no Y.Doc write happens here or anywhere in the pages code (rule 10).
 */
import * as Y from "yjs";
import {
  blockText,
  isEmptyBlock,
  type NeutralBlock,
  type NeutralPart,
} from "../../shared/pmd/block-digest.js";
import { CONTAINERS, MAX_LEAF_DEPTH } from "../../shared/pmd/leaf-walk.js";
import type { EditorBlocks, EditorNode } from "./pmd/block-runs.js";

/**
 * `el`'s neutral form, or null when its inline content is not text and leaves
 * (an embed that is not a string: y-tiptap deletes such text, so the window
 * would not hold it either).
 */
export function neutralOf(el: Y.XmlElement): NeutralBlock | null {
  const parts: NeutralPart[] = [];
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as { insert: unknown; attributes?: object }[]) {
        if (typeof op.insert !== "string") return null;
        const attrs = (op.attributes ?? {}) as Record<string, unknown>;
        // A mark set to null is no mark, as on the window's side.
        const marks = Object.keys(attrs).filter((k) => attrs[k] !== null && attrs[k] !== undefined);
        parts.push({ text: op.insert, marks });
      }
    } else if (child instanceof Y.XmlElement) parts.push({ leaf: child.nodeName });
    else return null;
  }
  return { type: el.nodeName, attrs: el.getAttributes(), parts };
}

/** The document's top-level blocks, read now, with lists, items and quotes walked into. */
export function editorBlocks(doc: Y.Doc): EditorBlocks {
  const nodes = doc
    .getXmlFragment("default")
    .toArray()
    .map((child, i) => editorNode(child, [i]));
  return {
    top: nodes.map(({ type, empty }) => ({ type, empty })),
    texts: nodes.map((n) => n.text),
    nodes,
  };
}

/**
 * One block as the run matcher reads it: a container's element children (the
 * walk stops at `MAX_LEAF_DEPTH`, as `leaf-walk.ts` does), a leaf's text.
 */
function editorNode(child: Y.XmlElement | Y.XmlText | Y.XmlHook, path: number[]): EditorNode {
  if (!(child instanceof Y.XmlElement)) return { type: "?", empty: false, text: null };
  if (CONTAINERS.has(child.nodeName)) {
    const kids =
      path.length >= MAX_LEAF_DEPTH
        ? []
        : child
            .toArray()
            .filter((c): c is Y.XmlElement => c instanceof Y.XmlElement)
            .map((c, j) => editorNode(c, [...path, j]));
    return { type: child.nodeName, empty: false, text: null, kids };
  }
  const neutral = neutralOf(child);
  return {
    type: child.nodeName,
    empty: neutral !== null && isEmptyBlock(neutral),
    text: neutral ? blockText(neutral) : null,
  };
}
