/**
 * Canonical form of mdast blocks, for deciding which blocks of a document are
 * unchanged since the file was read.
 *
 * A block parsed from disk and the same block read back out of the Y.Doc are
 * not equal as raw mdast: the Y.Doc mapping normalizes absent fields
 * (`lang: null`, `spread: false`, a dropped `start: 1`), merges adjacent text
 * and gives an empty quote a paragraph. Comparing both sides only after the
 * same real round trip (`mdastToYDoc` then `yDocToMdast`) makes "equal" mean
 * "the editor holds exactly this", whatever the mapping normalizes today or
 * tomorrow.
 */
import type { Nodes, Root, RootContent } from "mdast";
import * as Y from "yjs";
import { withInternal } from "../../../shared/origins.js";
import { mdastToYDoc, yDocToMdast } from "../mdast-ydoc.js";
import { dropSeparators } from "./write-tables.js";

/**
 * Drop unist `position` fields at every depth. Safe by name because the input
 * is mdast from the PMD reader or the Y.Doc mapping: no node there carries
 * user data under a key called `position` (attribute values live inside raw
 * `html` strings, never as object keys).
 */
function stripPositions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPositions);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "position" || v === undefined) continue;
    out[k] = stripPositions(v);
  }
  return out;
}

/** A stable string key for a canonical node. */
export function keyOf(node: Nodes): string {
  return JSON.stringify(stripPositions(node));
}

function roundTrip(children: RootContent[]): RootContent[] {
  const doc = new Y.Doc();
  try {
    // A scratch doc no one observes, but every Y.Doc write is origin-tagged.
    withInternal(doc, () => mdastToYDoc(doc, { type: "root", children } as Root));
    const root = yDocToMdast(doc);
    // A table pasted from a `.md` file holds what no table read from a `.pmd` does.
    dropSeparators(root);
    return root.children;
  } finally {
    doc.destroy();
  }
}

/**
 * Canonicalize a sibling list. One Y.Doc for the whole list; if the mapping
 * did not keep one Y.Doc block per mdast block (it splits image-only
 * paragraphs, which PMD never produces), fall back to one round trip per block
 * so the result still lines up index for index.
 */
export function canonicalize(children: RootContent[]): RootContent[] {
  const all = roundTrip(children);
  if (all.length === children.length) return all;
  return children.map((c) => {
    const one = roundTrip([c]);
    return one.length === 1
      ? one[0]
      : ({ type: "html", value: `\u0000unmatchable:${keyOf(c)}` } as RootContent);
  });
}
