import type { Editor } from "@tiptap/core";
import type { Node as PmNode, Schema } from "@tiptap/pm/model";
import * as Y from "yjs";
import { markdownToSlice } from "../../src/client/editor/utils/markdown-paste";
import type { PlainPasteTarget } from "../../src/client/editor/utils/plain-paste";
import { xmlTextPlain } from "../../src/server/file-io/mdast-ydoc";
import { makeMarkdownDoc } from "../helpers/ydoc-factory";

/**
 * One block of a document, as both Markdown readers describe it: the paste
 * parser (markdown-it, `markdownToSlice`) and the file loader (remark,
 * `makeMarkdownDoc`). Two documents with the same leaves hold the same blocks,
 * with the same attributes and text, in the same nesting.
 *
 * Both walkers stop at the same blocks (the schema's text blocks and its
 * childless nodes), compare every attribute that is set and is not the
 * schema's default, and read marks from text runs only.
 */
export interface Leaf {
  /**
   * The containers around the block, outermost first, each with its set
   * attributes: `orderedList{"start":4}>listItem`.
   */
  path: string;
  type: string;
  /** The block's own set attributes other than the two below: `{"level":6}`. */
  attrs: string;
  /**
   * The block's text. An inline node that is not text stands as a marker, so a
   * dropped line break or image shows: `one⟨hardBreak⟩two`.
   */
  text: string;
  language: unknown;
  mathFence: unknown;
  /** Every inline mark used in the block, sorted; a link carries its address and title. */
  marks: string[];
}

type Attrs = Record<string, unknown>;

/** The attributes that say something: set, and not the schema's default. */
function setAttrs(schema: Schema, name: string, attrs: Attrs, skip: string[] = []): string {
  const declared = schema.nodes[name]?.spec.attrs ?? {};
  const kept = Object.entries(attrs)
    .filter(([key, value]) => !skip.includes(key) && value !== null && value !== undefined)
    .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(declared[key]?.default))
    .sort(([a], [b]) => a.localeCompare(b));
  return kept.length ? JSON.stringify(Object.fromEntries(kept)) : "";
}

const OWN_FIELDS = ["language", "mathFence"];

function markName(name: string, attrs: unknown): string {
  if (name !== "link") return name;
  const { href, title } = (attrs ?? {}) as { href?: unknown; title?: unknown };
  return `link(${String(href ?? "")}${title ? ` "${String(title)}"` : ""})`;
}

const marker = (schema: Schema, name: string, attrs: Attrs): string =>
  `⟨${name}${setAttrs(schema, name, attrs)}⟩`;

/** Is this node where the walk stops: a text block, or a node that takes no content? */
function isLeafName(schema: Schema, name: string): boolean {
  const type = schema.nodes[name];
  return !type || type.isTextblock || type.isLeaf;
}

/** A container with nothing in it, so that one reader dropping it shows. */
const emptyContainer = (path: string[], name: string): Leaf => ({
  path: path.join(">"),
  type: `${name} (empty)`,
  attrs: "",
  text: "",
  language: null,
  mathFence: null,
  marks: [],
});

/** The leaves of `md` as a paste into `editor` reads it, into `target`. */
export function pastedLeaves(editor: Editor, md: string, target: PlainPasteTarget = {}): Leaf[] {
  const schema = editor.state.schema;
  const out: Leaf[] = [];
  const slice = markdownToSlice(md, schema, target);
  const walk = (node: PmNode, path: string[]): void => {
    const name = node.type.name;
    if (isLeafName(schema, name)) {
      const marks = new Set<string>();
      let text = "";
      node.forEach((child) => {
        if (!child.isText) {
          text += marker(schema, child.type.name, child.attrs);
          return;
        }
        text += child.text ?? "";
        for (const mark of child.marks) marks.add(markName(mark.type.name, mark.attrs));
      });
      out.push({
        path: path.join(">"),
        type: name,
        attrs: setAttrs(schema, name, node.attrs, OWN_FIELDS),
        text,
        language: node.attrs.language ?? null,
        mathFence: node.attrs.mathFence ?? null,
        marks: [...marks].sort(),
      });
      return;
    }
    if (node.childCount === 0) out.push(emptyContainer(path, name));
    node.forEach((child) => walk(child, [...path, name + setAttrs(schema, name, node.attrs)]));
  };
  slice?.content.forEach((node) => walk(node, []));
  return out;
}

/** The leaves of `md` as opening it as a file reads it. */
export function loadedLeaves(editor: Editor, md: string): Leaf[] {
  const schema = editor.state.schema;
  const doc = makeMarkdownDoc(md);
  const out: Leaf[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement, path: string[]): void => {
    for (const child of el.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const name = child.nodeName;
      const attrs = child.getAttributes() as Attrs;
      if (!isLeafName(schema, name)) {
        if (child.length === 0) out.push(emptyContainer(path, name));
        walk(child, [...path, name + setAttrs(schema, name, attrs)]);
        continue;
      }
      const marks = new Set<string>();
      let text = "";
      for (const kid of child.toArray()) {
        if (kid instanceof Y.XmlElement) {
          text += marker(schema, kid.nodeName, kid.getAttributes() as Attrs);
        } else if (kid instanceof Y.XmlText) {
          text += xmlTextPlain(kid);
          for (const op of kid.toDelta() as { attributes?: Attrs }[]) {
            for (const [mark, value] of Object.entries(op.attributes ?? {})) {
              marks.add(markName(mark, value));
            }
          }
        }
      }
      out.push({
        path: path.join(">"),
        type: name,
        attrs: setAttrs(schema, name, attrs, OWN_FIELDS),
        text,
        language: attrs.language ?? null,
        mathFence: attrs.mathFence ?? null,
        marks: [...marks].sort(),
      });
    }
  };
  walk(doc.getXmlFragment("default"), []);
  return out;
}

/**
 * For a paste whose target has no known format: a wrapped line pastes as a
 * space there and the loader keeps the line break, so outside a code block
 * both are read as a space. This also flattens a line break inside a formula,
 * so it proves nothing about those: a paste into a Markdown document (target
 * `{ format: "md" }`) is compared without it, and `math-paste.test.ts` checks
 * a formula's line end by itself.
 */
export function spaced(leaves: Leaf[]): Leaf[] {
  return leaves.map((l) =>
    l.type === "codeBlock" ? l : { ...l, text: l.text.replace(/\n/g, " ") },
  );
}
