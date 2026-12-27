import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../shared/constants";
import { readHeadingAttrs } from "../../shared/pmd/view";

export type HeadingEntry = { text: string; level: number; pos: number };

/**
 * A heading's text as the reader sees it: a `.pmd` heading's attribute block
 * (`## Why {#why}`, kept as its last raw run) is drawn hidden, so the outline
 * leaves it out too.
 */
export function headingText(node: PmNode): string {
  let tail = "";
  let tailFrom = 0;
  let at = 0;
  node.forEach((child) => {
    const raw = child.isText && child.marks.some((mk) => mk.type.name === RAW_MARKDOWN_MARK);
    if (raw) {
      if (tail === "") tailFrom = at;
      tail += child.text ?? "";
    } else {
      tail = "";
    }
    at += child.isText ? (child.text ?? "").length : child.textContent.length;
  });
  const text = node.textContent;
  if (!tail || !readHeadingAttrs(tail)) return text;
  // `# {.cover}`: nothing but the block, which the editor then shows as written.
  return text.slice(0, tailFrom).trimEnd() || text;
}

/**
 * Is the heading an entry was built from still the node at its position?
 *
 * A list of headings is a snapshot, and the document can change between
 * building it and someone picking from it. A jump on a stale position is
 * harmless on its own (it lands somewhere near), but OPENING the collapsed
 * sections around it is saved, so that only happens for the same heading: a
 * heading node at that position, with the entry's level and text.
 */
export function isSameHeading(doc: PmNode, entry: HeadingEntry): boolean {
  if (entry.pos < 0 || entry.pos >= doc.content.size) return false;
  const node = doc.nodeAt(entry.pos);
  if (node?.type.name !== "heading") return false;
  return node.attrs.level === entry.level && headingText(node) === entry.text;
}

/**
 * Every heading in the document, nested ones included — for NAVIGATION.
 *
 * The command palette's `#` jump uses this: a heading inside a list item or a
 * blockquote is still a heading the reader can see and wants to jump to, so
 * excluding it would drop a destination for no benefit.
 *
 * `descendants`, not `forEach`, precisely because nested headings must be found.
 * That is affordable here — the palette walks on demand, only while the `#`
 * prefix is active — which is why this is a separate function from
 * `walkSectionHeadings` rather than a flag on one.
 */
export function walkHeadings(ed: Editor): HeadingEntry[] {
  const result: HeadingEntry[] = [];
  ed.state.doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return true;
    if (node.attrs.level <= 3) {
      result.push({ text: headingText(node), level: node.attrs.level as number, pos });
    }
    // A heading holds only inline content — nothing under it can be a heading.
    return false;
  });
  return result;
}

/**
 * Top-level headings only — for anything treating a heading as a SECTION.
 *
 * `OutlinePanel` derives section boundaries from consecutive entries
 * (`sectionEnd = headings[i + 1].pos`) to bucket annotations, so every entry it
 * receives becomes a document section. A heading nested in a list item is not a
 * section: counting one would list a bullet as a document heading and skew every
 * bucket after it.
 *
 * A nested heading was always reachable — `- text` followed by an indented
 * `## Sub` has always parsed — so this distinction was always needed; #1664
 * widening `listItem` to `block+` made the ordinary spelling (`- # Section`)
 * loadable and the case common. `heading-collapse.ts` applies the same rule for
 * its chevron; the two must agree on what a section is.
 *
 * `forEach` rather than `descendants` makes "top-level only" structural instead
 * of a filter applied after visiting everything, which matters because
 * `useHeadings.svelte.ts` re-runs this on every editor `update` — per keystroke.
 * `forEach`'s offset IS the absolute position for a direct child of `doc`.
 */
export function walkSectionHeadings(ed: Editor): HeadingEntry[] {
  const result: HeadingEntry[] = [];
  ed.state.doc.forEach((node, offset) => {
    if (node.type.name !== "heading") return;
    if (node.attrs.level <= 3) {
      result.push({ text: headingText(node), level: node.attrs.level as number, pos: offset });
    }
  });
  return result;
}
