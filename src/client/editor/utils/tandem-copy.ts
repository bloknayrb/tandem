// Copy and paste between two places in Tandem.
//
// The clipboard's HTML cannot carry all a Markdown document holds: a footnote, an
// HTML block or an image within a line is the file's own source, and reading THAT
// back from HTML would let any web page put source into a file (ADR-042). So a
// copy also stays here, in memory, and the HTML carries only its id. A paste with
// that id takes the kept copy instead of the HTML.
//
// The id is a hint, not a proof: what the HTML says has to read the same as the
// kept copy, so a page that repeats an id can at most paste what the user copied.

import {
  DOMSerializer,
  Fragment,
  type Node as PmNode,
  type ResolvedPos,
  Slice,
} from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { sanitizeImageSrc } from "../../../shared/image-src-safety";
import { generateCopyId } from "../../../shared/utils";
import { isRaw } from "../extensions/markdown-html";
import { parseAlignAttribute } from "../extensions/table-align-commands";
import { COPY_ONLY_ATTR } from "./paste-html";
import {
  asProse,
  isSource,
  mapSlice,
  textForLoneTags,
  withContent,
  withoutAnySource,
  withoutSource,
} from "./paste-source";
import { keepsLineEnds, pasteTarget } from "./plain-paste";

const COPY_ID_ATTR = "data-tandem-copy";

interface Kept {
  id: string;
  /** As JSON: a node would keep its tab's whole editor alive after the tab is closed. */
  json: unknown;
  format: string;
}
/**
 * The last copies made in this window, newest first. More than one, because dragging
 * a selection makes a copy too, and the clipboard still holds the one before it.
 */
let kept: Kept[] = [];
const KEEP = 5;
/** The id for the HTML being written; none for a file whose copies are not kept. */
let writing: string | null = null;
/** HTML being pasted, with the id in it, between `noteCopyId` and `readTandemCopy`. */
let pasting: { id: string | null } | null = null;

// --- changing a slice -----------------------------------------------------

/** Changes the textblock at the slice's open start (or end), if it has one there. */
function atEdge(slice: Slice, end: boolean, change: (block: PmNode) => PmNode): Slice {
  const depth = end ? slice.openEnd : slice.openStart;
  const walk = (content: Fragment, left: number): Fragment => {
    const node = end ? content.lastChild : content.firstChild;
    if (!node || left === 0) return content;
    const next = node.isTextblock ? change(node) : withContent(node, walk(node.content, left - 1));
    return next === node ? content : content.replaceChild(end ? content.childCount - 1 : 0, next);
  };
  const content = walk(slice.content, depth);
  return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd);
}

/** The inline content of a slice cut from one textblock. */
function innermost(slice: Slice): Fragment {
  let { content } = slice;
  while (content.firstChild && !content.firstChild.isInline) content = content.firstChild.content;
  return content;
}

/** Takes the source mark off a run that the selection cut through. */
function uncut(block: PmNode, end: boolean): PmNode {
  const node = end ? block.lastChild : block.firstChild;
  if (!node?.marks.some(isSource)) return block;
  return block.copy(
    block.content.replaceChild(end ? block.childCount - 1 : 0, withoutSource(node)),
  );
}

/**
 * The slice as it can go into another place in the document. A block of source
 * taken whole stays a block of its own; part of one, or part of a run of source,
 * is ordinary text.
 */
function trimSource(slice: Slice, $from: ResolvedPos, $to: ResolvedPos): Slice {
  const startWhole = $from.parentOffset === 0;
  const endWhole = $to.parentOffset === $to.parent.content.size;
  const one = $from.sameParent($to);
  const closeStart = isRaw($from.parent) && startWhole && (!one || endWhole);
  const closeEnd = isRaw($to.parent) && endWhole && (!one || startWhole);
  let out = atEdge(slice, false, (block) => {
    if (!isRaw(block)) return $from.textOffset > 0 ? uncut(block, false) : block;
    return closeStart ? block : asProse(block);
  });
  out = atEdge(out, true, (block) => {
    if (!isRaw(block)) return $to.textOffset > 0 ? uncut(block, true) : block;
    return closeEnd ? block : asProse(block);
  });
  const { parent } = $from;
  if (one && !(startWhole && endWhole) && parent.isTextblock && !parent.type.spec.code) {
    // A few words of a heading or a list item are words, not a heading or a list.
    const words = parent.type.schema.nodes.paragraph.create(null, innermost(out));
    return new Slice(Fragment.from(words), 1, 1);
  }
  return new Slice(out.content, closeStart ? 0 : out.openStart, closeEnd ? 0 : out.openEnd);
}

/** Source that a table cell cannot hold goes in as text, and a cell is one line. */
function forCell(slice: Slice): Slice {
  return mapSlice(slice, (node, parent) => {
    if (isRaw(node)) return asProse(node);
    const text = node.text ?? "";
    if (!/[|\n]/.test(text) || parent?.type.spec.code) return node;
    return withoutSource(node.type.schema.text(text.replace(/\s*\n\s*/g, " "), node.marks));
  });
}

/** Front matter counts only at the top of a file, so anywhere else it is text. */
function placeFrontmatter(slice: Slice, { doc, selection }: EditorState): Slice {
  const size = doc.content.size;
  const wholeFile = selection.from <= 1 && (size <= 2 || selection.to >= size - 1);
  const top = wholeFile ? slice.content.firstChild : null;
  return mapSlice(slice, (node) =>
    isRaw(node) && node.attrs.markdownFrontmatter && node !== top ? asProse(node) : node,
  );
}

/** Everything the slice shows: its words, and a name for each thing that has none. */
const shown = ({ content }: Slice): string =>
  content
    .textBetween(0, content.size, " ", (leaf) => `\ufffc${leaf.type.name}`)
    .replace(/\s+/g, "");

// --- copying --------------------------------------------------------------

/** Keeps what is being copied, for a paste elsewhere in Tandem. */
export function keepCopy(slice: Slice, state: EditorState, format: string | undefined): void {
  writing = null;
  if (!format || !keepsLineEnds(format)) return;
  const { $from, $to } = state.selection;
  // Not `crypto.randomUUID`, which a page on plain http does not have.
  writing = generateCopyId();
  kept = [
    { id: writing, json: trimSource(slice, $from, $to).toJSON(), format },
    ...kept.slice(0, KEEP - 1),
  ];
}

const add = (el: Element, css: string): void => {
  const own = el.getAttribute("style");
  el.setAttribute("style", own ? `${own.replace(/;?\s*$/, ";")} ${css}` : css);
};

/**
 * What Word, Google Docs and mail programs need spelled out: they have none of
 * the editor's styles, so a table came out without lines, a list double spaced
 * and a task as a plain bullet.
 */
function dressForOthers(root: DocumentFragment): void {
  for (const p of root.querySelectorAll("li > p, td > p, th > p")) {
    // With its unit: LibreOffice passes over a bare `0`.
    add(p, "margin: 0cm");
  }
  for (const p of root.querySelectorAll("p:empty")) {
    p.append(root.ownerDocument.createElement("br"));
    p.lastElementChild?.setAttribute(COPY_ONLY_ATTR, "");
  }
  for (const li of root.querySelectorAll("li[data-checked]")) {
    const box = root.ownerDocument.createElement("span");
    box.setAttribute(COPY_ONLY_ATTR, "");
    box.textContent = li.getAttribute("data-checked") === "true" ? "☑ " : "☐ ";
    (li.querySelector(":scope > p") ?? li).prepend(box);
    add(li, "list-style-type: none");
  }
  for (const code of root.querySelectorAll("code, pre")) {
    add(code, "font-family: Consolas, Menlo, monospace");
  }
  for (const a of root.querySelectorAll("a")) {
    a.removeAttribute("target");
    a.removeAttribute("rel");
    if (a.getAttribute("title") === a.getAttribute("href")) a.removeAttribute("title");
  }
  for (const table of root.querySelectorAll("table")) dressTable(table);
  for (const cell of root.querySelectorAll("td, th")) {
    add(cell, "border: 1px solid gray");
    // A copied row or cell stands without its table.
    if (!cell.closest("table")) add(cell, "padding: 4px 8px");
  }
}

function dressTable(table: Element): void {
  table.removeAttribute("style");
  add(table, "border-collapse: collapse");
  // Not as `padding` on the cells: LibreOffice then makes the columns so narrow that
  // their words break.
  table.setAttribute("cellpadding", "6");
  table.querySelector("colgroup")?.remove();
  const align = parseAlignAttribute(table.getAttribute("data-align"));
  if (!align) return;
  for (const row of table.querySelectorAll("tr")) {
    for (const [i, cell] of Array.from(row.children).entries()) {
      const side = align[i];
      if (side === "left" || side === "right" || side === "center") {
        add(cell, `text-align: ${side}`);
      }
    }
  }
}

/** Writes the clipboard's HTML: the schema's own, dressed, with the copy's id on it. */
export const clipboardSerializer = {
  serializeFragment(content: Fragment, options?: { document?: Document }): DocumentFragment {
    const schema = content.firstChild?.type.schema;
    const doc = options?.document ?? document;
    if (!schema) return doc.createDocumentFragment();
    const out = DOMSerializer.fromSchema(schema).serializeFragment(content, {
      document: doc,
    }) as DocumentFragment;
    dressForOthers(out);
    // Source shown as text keeps its lines; a paragraph's own soft ones are spaces.
    content.forEach((node, _offset, i) => {
      if (isRaw(node) && out.children[i]) add(out.children[i], "white-space: pre-wrap");
    });
    if (writing) out.firstElementChild?.setAttribute(COPY_ID_ATTR, writing);
    return out;
  },
} as unknown as DOMSerializer;

// --- pasting --------------------------------------------------------------

/** Reads the copy's id from HTML about to be parsed. */
export function noteCopyId(html: string): void {
  pasting = { id: new RegExp(`\\b${COPY_ID_ATTR}="([\\w-]{8,40})"`).exec(html)?.[1] ?? null };
}

/** The kept copy that `parsed` stands for, or `parsed`; an image only with an address that may load. */
export function readTandemCopy(
  parsed: Slice,
  state: EditorState,
  plain: boolean,
  format: string | undefined,
): Slice {
  const html = pasting;
  pasting = null;
  if (!html) return checkImages(parsed);
  const own = html.id && !plain ? kept.find((copy) => copy.id === html.id) : undefined;
  if (own?.format === format && own) {
    try {
      const slice = Slice.fromJSON(state.schema, own.json);
      if (shown(slice) === shown(parsed)) {
        const inCell = pasteTarget(state.selection.$from) === "cell";
        const placed = inCell ? forCell(slice) : placeFrontmatter(slice, state);
        return checkImages(textForLoneTags(placed));
      }
    } catch (err) {
      console.warn("[paste] the kept copy did not fit this document:", err);
    }
  }
  return checkImages(withoutAnySource(parsed));
}

/** An image whose address is not one a file may hold becomes its description. */
function checkImages(slice: Slice): Slice {
  return mapSlice(slice, (node, parent) => {
    if (node.type.name !== "image" || sanitizeImageSrc(node.attrs.src) !== null) return node;
    const { schema } = node.type;
    const alt = node.attrs.alt ? schema.text(String(node.attrs.alt)) : null;
    if (alt && parent?.inlineContent) return alt;
    // A list item or a cell must hold a block.
    return alt || parent?.childCount === 1 ? schema.nodes.paragraph.create(null, alt) : null;
  });
}
