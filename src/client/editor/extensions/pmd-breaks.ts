import type { Node as PmNode } from "@tiptap/pm/model";
import { RAW_MARKDOWN_MARK } from "../../../shared/constants";
import { startsBlock } from "../../../shared/pmd/block-starts";
import { opensTable } from "../../../shared/pmd/table";
import { type Marker, readHeadingAttrs, readMarker } from "../../../shared/pmd/view";
import {
  type BreakRule,
  DEFAULT_BREAK_RULES,
  resolveBreaks,
  type StyleElement,
} from "../../../shared/pmd/view-data";

/**
 * Where a `.pmd`'s style puts page breaks (LAYOUT 3.3, 8.1), as editor
 * positions. The editor's blocks are matched against the style's break rules
 * as LAYOUT 3.1 names them: `h1`–`h6`, `p`, `pre`, a directive by its name,
 * with the id and classes of its attribute block, inside the directives and
 * containers that hold it.
 */

const markerCache = new WeakMap<PmNode, Marker | null>();

/** A raw paragraph's directive marker, cached by node identity. */
export function markerOf(node: PmNode): Marker | null {
  if (node.type.name !== "paragraph" || !node.attrs.markdownHtml) return null;
  const cached = markerCache.get(node);
  if (cached !== undefined) return cached;
  const m = readMarker(node.textContent);
  markerCache.set(node, m);
  return m;
}

const TYPES: Record<string, string> = {
  paragraph: "p",
  codeBlock: "pre",
  blockquote: "blockquote",
  bulletList: "ul",
  orderedList: "ol",
  listItem: "li",
  taskList: "ul",
  taskItem: "li",
  table: "table",
  tableRow: "tr",
  tableHeader: "th",
  tableCell: "td",
  horizontalRule: "hr",
};

/** The attribute block a heading's last raw run holds, if any. */
function headingAttrs(node: PmNode): { id?: string; classes?: string[] } {
  let tail = "";
  node.forEach((child) => {
    const raw = child.isText && child.marks.some((mk) => mk.type.name === RAW_MARKDOWN_MARK);
    tail = raw ? tail + (child.text ?? "") : "";
  });
  const a = tail ? readHeadingAttrs(tail) : null;
  return a?.kind === "attrs" ? { id: a.id, classes: a.classes } : {};
}

const rawTableCache = new WeakMap<PmNode, StyleElement | null>();

/**
 * A raw block that is a table by its grammar (LAYOUT 3.1), with a `::: table`
 * directive's id and classes: a `::: table` opener, or rows with a delimiter row. Drawn or not
 * (past the draw caps, or a shape the drawing leaves as source), it is a `table`.
 */
export function rawTableOf(node: PmNode): StyleElement | null {
  if (node.type.name !== "paragraph" || !node.attrs.markdownHtml) return null;
  const hit = rawTableCache.get(node);
  if (hit !== undefined) return hit;
  const text = node.textContent;
  const nl = text.indexOf("\n");
  const first = nl === -1 ? "" : text.slice(0, nl).trimStart();
  const m = first ? readMarker(first) : null;
  let el: StyleElement | null = null;
  if (m?.kind === "open" && m.name === "table")
    el = { type: "table", id: m.id, classes: m.classes };
  else if (first.includes("|") && !startsBlock(first) && opensTable(first, secondLine(text, nl)))
    // Pipe rows, with or without a pipe at each end (spec 51172ab).
    el = { type: "table" };
  rawTableCache.set(node, el);
  return el;
}

/** The line after the first (`nl` is the first newline), or "" for none. */
function secondLine(text: string, nl: number): string {
  if (nl === -1) return "";
  const end = text.indexOf("\n", nl + 1);
  return text.slice(nl + 1, end === -1 ? undefined : end);
}

function elementOf(node: PmNode): StyleElement | null {
  if (node.type.name === "heading") {
    return { type: `h${node.attrs.level as number}`, ...headingAttrs(node) };
  }
  const table = rawTableOf(node);
  if (table) return table;
  const type = TYPES[node.type.name];
  return type ? { type } : null;
}

const resolveCache = new WeakMap<
  PmNode,
  { rules: readonly BreakRule[]; key: string; b: { before: boolean; after: boolean } }
>();

function sig(el: StyleElement): string {
  return `${el.type}#${el.id ?? ""}\u0000${(el.classes ?? []).join("\u0000")}`;
}

/**
 * `resolveBreaks` for one block, cached by node identity: y-prosemirror keeps
 * unchanged blocks' nodes, so a keystroke re-matches only the block it edits.
 */
function resolveFor(
  node: PmNode,
  rules: readonly BreakRule[],
  el: StyleElement,
  outer: readonly StyleElement[],
): { before: boolean; after: boolean } {
  const key = outer.map(sig).join(" ");
  const hit = resolveCache.get(node);
  if (hit && hit.rules === rules && hit.key === key) return hit.b;
  const b = resolveBreaks(rules, el, outer);
  resolveCache.set(node, { rules, key, b });
  return b;
}

export interface Breaks {
  /** Positions between blocks where a new sheet starts. */
  gaps: Set<number>;
  /** `page-break` leaves the style has turned off, drawn as a plain leaf. */
  pageBreakOff: Set<number>;
}

/** The page breaks a style's rules put in `doc`. */
export function findBreaks(doc: PmNode, rules: readonly BreakRule[]): Breaks {
  const out: Breaks = { gaps: new Set(), pageBreakOff: new Set() };
  // With only the default sheet, the page-break leaves draw their own gaps.
  if (rules === DEFAULT_BREAK_RULES || rules.length <= DEFAULT_BREAK_RULES.length) return out;
  walk(doc, 0, [], rules, out);
  // A break with no text before it (or none after it) starts no sheet:
  // that covers the body's very start and end, and the inside of a wrapper
  // that opens or closes the body.
  const [first, last] = textExtent(doc);
  for (const gap of out.gaps) if (gap <= first || gap >= last) out.gaps.delete(gap);
  return out;
}

/** Where the first textblock starts and the last one ends; a directive's marker line is not text. */
function textExtent(doc: PmNode): [number, number] {
  let first = -1;
  let last = -1;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (markerOf(node)) return false;
    if (first < 0) first = pos;
    last = pos + node.nodeSize;
    return false;
  });
  return first < 0 ? [doc.content.size, 0] : [first, last];
}

interface Open {
  el: StyleElement;
  after: boolean;
}

/** A directive marker: an opener's after-break waits for its closer. */
function markerBreaks(
  node: PmNode,
  m: Exclude<Marker, { kind: "close" }>,
  pos: number,
  end: number,
  outer: StyleElement[],
  rules: readonly BreakRule[],
  stack: Open[],
  out: Breaks,
): void {
  const el: StyleElement = { type: m.name, id: m.id, classes: m.classes };
  const b = resolveFor(node, rules, el, outer);
  const pageBreak = m.kind === "leaf" && m.name === "page-break";
  if (pageBreak && !b.before) out.pageBreakOff.add(pos);
  // A page-break leaf that stays on draws its own gap; one more would double it.
  if (b.before && !pageBreak) out.gaps.add(pos);
  if (m.kind === "open") stack.push({ el, after: b.after });
  else if (b.after) out.gaps.add(end);
}

/** An ordinary block, and the blocks inside it. */
function blockBreaks(
  node: PmNode,
  pos: number,
  end: number,
  outer: StyleElement[],
  rules: readonly BreakRule[],
  out: Breaks,
): void {
  const el = elementOf(node);
  if (!el) return;
  const b = resolveFor(node, rules, el, outer);
  if (b.before) out.gaps.add(pos);
  if (b.after) out.gaps.add(end);
  if (!node.isTextblock && node.childCount > 0 && node.firstChild?.isBlock) {
    walk(node, pos + 1, [...outer, el], rules, out);
  }
}

function walk(
  parent: PmNode,
  start: number,
  ancestors: StyleElement[],
  rules: readonly BreakRule[],
  out: Breaks,
): void {
  const stack: Open[] = [];
  parent.forEach((node, offset) => {
    const pos = start + offset;
    const end = pos + node.nodeSize;
    const m = markerOf(node);
    const outer = [...ancestors, ...stack.map((o) => o.el)];
    if (m?.kind === "close") {
      if (stack.pop()?.after) out.gaps.add(end);
    } else if (m) {
      markerBreaks(node, m, pos, end, outer, rules, stack, out);
    } else {
      blockBreaks(node, pos, end, outer, rules, out);
    }
  });
  // An unclosed directive runs to the end of its container.
  for (const open of stack) if (open.after) out.gaps.add(start + parent.content.size);
}

const outerIndexes = new WeakMap<PmNode, Map<number, StyleElement[]>>();

/**
 * What each raw table sits inside (LAYOUT 3.1), outermost first, by its position,
 * as `walk` builds it for the breaks: each container on the way down, and the
 * directives open before it among each container's children. A drawn table's
 * number marks inherit through these. One walk per document, kept while the
 * document is (a caret move or another build of the same document reuses it).
 */
export function tableOuters(doc: PmNode): Map<number, StyleElement[]> {
  let index = outerIndexes.get(doc);
  if (!index) {
    index = new Map();
    indexWalk(doc, 0, [], index);
    outerIndexes.set(doc, index);
  }
  return index;
}

function indexWalk(
  parent: PmNode,
  start: number,
  ancestors: StyleElement[],
  index: Map<number, StyleElement[]>,
): void {
  const stack: StyleElement[] = [];
  let outer = ancestors;
  parent.forEach((node, offset) => {
    const m = markerOf(node);
    if (m?.kind === "close" || m?.kind === "open") {
      if (m.kind === "close") stack.pop();
      else stack.push({ type: m.name, id: m.id, classes: m.classes });
      outer = [...ancestors, ...stack];
      return;
    }
    if (m) return;
    if (rawTableOf(node)) {
      index.set(start + offset, outer);
      return;
    }
    // As `blockBreaks`: a container with no style element is not walked into.
    const el = elementOf(node);
    if (el && !node.isTextblock && node.childCount > 0 && node.firstChild?.isBlock) {
      indexWalk(node, start + offset + 1, [...outer, el], index);
    }
  });
}
