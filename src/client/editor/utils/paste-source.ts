// Markdown source in a slice: text that is saved unescaped, as a `rawMarkdown` run
// or a raw paragraph (ADR-042). What the paste and copy paths do to it is here.

import { Fragment, type Mark, type Node as PmNode, Slice } from "@tiptap/pm/model";
import { isRaw, RAW_ATTRS } from "../extensions/markdown-html";

/** `null` drops the node. */
type Change = (node: PmNode, parent: PmNode | null) => PmNode | null;

/** Applies `change` to every node, the inner ones first. */
function mapFragment(content: Fragment, change: Change, parent: PmNode | null = null): Fragment {
  const out: PmNode[] = [];
  let changed = false;
  content.forEach((node) => {
    const inner = node.isLeaf ? node : withContent(node, mapFragment(node.content, change, node));
    const next = change(inner, parent);
    if (next !== node) changed = true;
    if (next) out.push(next);
  });
  return changed ? Fragment.from(out) : content;
}

/** The slice with `change` applied to every node, as open as it was. */
export function mapSlice(slice: Slice, change: Change): Slice {
  const content = mapFragment(slice.content, change);
  return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd);
}

export const withContent = (node: PmNode, content: Fragment): PmNode =>
  content === node.content ? node : node.copy(content);

/** A raw paragraph as an ordinary one. */
export function asProse(node: PmNode): PmNode {
  const attrs = { ...node.attrs };
  for (const k of RAW_ATTRS) attrs[k] = null;
  return node.type.create(attrs, node.content, node.marks);
}

export const isSource = (m: Mark): boolean => m.type.name === "rawMarkdown";
export const withoutSource = (node: PmNode): PmNode =>
  node.mark(node.marks.filter((m) => !isSource(m)));

/**
 * HTML never makes source. The schema's `parseHTML` sees to its elements, but
 * ProseMirror builds the nodes around them from the JSON in `data-pm-slice`, with
 * whatever attributes that names.
 */
export function withoutAnySource(slice: Slice): Slice {
  return mapSlice(slice, (node) => {
    if (isRaw(node)) return asProse(node);
    return node.marks.some(isSource) ? withoutSource(node) : node;
  });
}

/** The places in `block` of tags that have a line to themselves. */
function loneTags(block: PmNode): Set<number> {
  const lines: { text: string; tags: number[] }[] = [{ text: "", tags: [] }];
  block.forEach((node, _offset, i) => {
    const parts = node.isText ? (node.text ?? "").split(/[\r\n]/) : ["", ""];
    for (const [k, part] of parts.entries()) {
      if (k > 0) lines.push({ text: "", tags: [] });
      lines[lines.length - 1].text += part;
    }
    if (node.marks.some(isSource)) lines[lines.length - 1].tags.push(i);
  });
  return new Set(lines.filter((l) => /^<[^<>]*>$/.test(l.text.trim())).flatMap((l) => l.tags));
}

/**
 * A tag with a line to itself would open an HTML block in the saved file, and every
 * line below it would be read as HTML, its backslashes and all. That one is text.
 * Asked of the finished slice, line by line as it will be saved: what stood beside
 * the tag in the pasted text may have come to nothing (an empty link, an image
 * without a description), and `&#10;` is a line end too.
 */
export function textForLoneTags(slice: Slice): Slice {
  return mapSlice(slice, (block) => {
    if (!block.isTextblock || isRaw(block) || block.type.spec.code) return block;
    const alone = loneTags(block);
    if (alone.size === 0) return block;
    const nodes: PmNode[] = [];
    block.forEach((node, _offset, i) => {
      nodes.push(alone.has(i) ? withoutSource(node) : node);
    });
    return block.copy(Fragment.from(nodes));
  });
}
