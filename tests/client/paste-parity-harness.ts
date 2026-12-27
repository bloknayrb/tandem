import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { markdownToSlice } from "../../src/client/editor/utils/markdown-paste";
import { xmlTextPlain } from "../../src/server/file-io/mdast-ydoc";
import { makeMarkdownDoc } from "../helpers/ydoc-factory";

/**
 * One text block of a document, as both Markdown readers describe it: the
 * paste parser (markdown-it, `markdownToSlice`) and the file loader (remark,
 * `makeMarkdownDoc`). Two documents with the same leaves hold the same blocks
 * with the same text in the same nesting.
 */
export interface Leaf {
  /** The containers around the block, outermost first, e.g. `bulletList>listItem`. */
  path: string;
  type: string;
  text: string;
  language: unknown;
  mathFence: unknown;
  /** Every inline mark used in the block, sorted: `bold`, `link`, … */
  marks: string[];
}

function marksOf(block: PmNode): string[] {
  const names = new Set<string>();
  block.descendants((node) => {
    for (const mark of node.marks) names.add(mark.type.name);
  });
  return [...names].sort();
}

/** The leaves of `md` as a paste into `editor` reads it. */
export function pastedLeaves(editor: Editor, md: string): Leaf[] {
  const out: Leaf[] = [];
  const slice = markdownToSlice(md, editor.state.schema);
  const walk = (node: PmNode, path: string[]): void => {
    if (node.isTextblock || node.isLeaf) {
      out.push({
        path: path.join(">"),
        type: node.type.name,
        text: node.textContent,
        language: node.attrs.language ?? null,
        mathFence: node.attrs.mathFence ?? null,
        marks: marksOf(node),
      });
      return;
    }
    node.forEach((child) => walk(child, [...path, node.type.name]));
  };
  slice?.content.forEach((node) => walk(node, []));
  return out;
}

/** The leaves of `md` as opening it as a file reads it. */
export function loadedLeaves(md: string): Leaf[] {
  const doc = makeMarkdownDoc(md);
  const out: Leaf[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement, path: string[]): void => {
    for (const child of el.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const kids = child.toArray();
      if (kids.some((k) => k instanceof Y.XmlText) || kids.length === 0) {
        out.push({
          path: path.join(">"),
          type: child.nodeName,
          text: kids.map((k) => (k instanceof Y.XmlText ? xmlTextPlain(k) : "")).join(""),
          language: child.getAttribute("language") ?? null,
          mathFence: child.getAttribute("mathFence") ?? null,
          marks: [
            ...new Set(
              kids.flatMap((k) =>
                k instanceof Y.XmlText
                  ? k
                      .toDelta()
                      .flatMap((op: { attributes?: object }) => Object.keys(op.attributes ?? {}))
                  : [],
              ),
            ),
          ].sort(),
        });
      } else walk(child, [...path, child.nodeName]);
    }
  };
  walk(doc.getXmlFragment("default"), []);
  return out;
}

/**
 * A wrapped line pastes as a space; the loader keeps the line break. Inside a
 * code block or a formula both keep it.
 */
export function spaced(leaves: Leaf[]): Leaf[] {
  return leaves.map((l) =>
    l.type === "codeBlock" ? l : { ...l, text: l.text.replace(/\n/g, " ") },
  );
}
