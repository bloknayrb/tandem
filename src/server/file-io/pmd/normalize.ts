/**
 * Bring an edited body to what PMD 0.1 can hold, before it is written and
 * before the read-back compares against it.
 *
 * The editor can produce things PMD has no syntax for, or writes in only one
 * way. Each is mapped to the form the file will read back as, so an ordinary
 * edit is saved rather than refused by the read-back check:
 *
 * - an empty paragraph, and whitespace or a hard break at the edge of a
 *   paragraph, heading or cell: dropped (Markdown has no blank paragraph; a
 *   trailing `\` would read as a backslash); whitespace at a mark's edge is
 *   moved outside it, as the writer does;
 * - a mark PMD has no syntax for (strikethrough, …): its plain text, reported;
 * - inline code that cannot be fenced (an edge backtick, a `|` in a table
 *   cell): plain text, reported;
 * - an image: the raw `![alt](url)` run the reader keeps images as (its title
 *   is dropped, reported as dropped formatting);
 * - a link: no title (PMD links have none), whitespace in the URL written as
 *   `%20`, and a link with no URL becomes its text;
 * - a task item: PMD has no checkbox, so the box is kept as the text `[x] ` or
 *   `[ ] ` at the start of the item, and reported.
 */
import type { ListItem, Nodes, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import { imageSource, pmdUrl } from "./write.js";

export interface NormalizeReport {
  droppedMarks: boolean;
  tasksAsText: boolean;
}

/** Where phrasing sits: a paragraph keeps line breaks; a heading or table cell is one line. */
type Place = "para" | "line" | "cell";

function cleanText(value: string, place: Place): string {
  if (place !== "para") return value.replace(/\s*\n\s*/g, " ");
  return value.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n");
}

/** Edge whitespace of a mark is written outside its delimiters (`wrapMark`). */
function isSpaceOrBreak(n: PhrasingContent): boolean {
  return n.type === "break" || (n.type === "text" && /^\s*$/.test(n.value));
}

/** Move the edge whitespace of a mark's first and last text out to lead / tail. */
function splitEdgeSpace(
  kids: PhrasingContent[],
  lead: PhrasingContent[],
  tail: PhrasingContent[],
): void {
  const first = kids[0];
  if (first?.type === "text") {
    const ws = /^\s*/.exec(first.value)?.[0] ?? "";
    if (ws) lead.push({ type: "text", value: ws });
    kids[0] = { ...first, value: first.value.slice(ws.length) };
  }
  const last = kids[kids.length - 1];
  if (last?.type === "text") {
    const ws = /\s*$/.exec(last.value)?.[0] ?? "";
    if (ws) tail.unshift({ type: "text", value: ws });
    kids[kids.length - 1] = { ...last, value: last.value.slice(0, last.value.length - ws.length) };
  }
}

/**
 * Whitespace and hard breaks at a mark's edges are written outside its
 * delimiters (`wrapMark`), so they are moved out here too: a break left
 * inside would put its `\` against the closing `*`, escaping it.
 */
function hoistEdges(mark: PhrasingContent & { children: PhrasingContent[] }): PhrasingContent[] {
  const kids = [...mark.children];
  const lead: PhrasingContent[] = [];
  const tail: PhrasingContent[] = [];
  while (kids.length > 0 && isSpaceOrBreak(kids[0])) lead.push(kids.shift() as PhrasingContent);
  while (kids.length > 0 && isSpaceOrBreak(kids[kids.length - 1])) {
    tail.unshift(kids.pop() as PhrasingContent);
  }
  splitEdgeSpace(kids, lead, tail);
  const inner = kids.filter((k) => !(k.type === "text" && k.value === ""));
  return [
    ...lead,
    ...(inner.length > 0 ? [{ ...mark, children: inner } as PhrasingContent] : []),
    ...tail,
  ];
}

function inlineCode(value: string, place: Place, report: NormalizeReport): PhrasingContent[] {
  const v = value.replace(/\n/g, " ");
  if (v === "") return [];
  // A code span cannot start or end with a backtick (it would join the fence),
  // and a `|` in one would split a table cell: such code is written as text.
  // A run of two backticks inside needs a fence of three, which at the start
  // of a line would open a code block: such code is written as text too.
  if (/^`|`$|``/.test(v) || (place === "cell" && v.includes("|"))) {
    report.droppedMarks = true;
    return [{ type: "text", value: v }];
  }
  return [{ type: "inlineCode", value: v }];
}

function link(n: PhrasingContent & { type: "link" }, place: Place, report: NormalizeReport) {
  if (n.title) report.droppedMarks = true;
  const children = phrasing(n.children, place, report);
  if (n.url === "") return children;
  const url = place === "cell" ? pmdUrl(n.url).replace(/\|/g, "%7C") : pmdUrl(n.url);
  return [{ ...n, url, title: null, children }];
}

function one(n: PhrasingContent, place: Place, report: NormalizeReport): PhrasingContent[] {
  switch (n.type) {
    case "text":
      return [{ ...n, value: cleanText(n.value, place) }];
    case "break":
      return place === "para" ? [n] : [{ type: "text", value: " " }];
    case "html":
      return [n];
    case "inlineCode":
      return inlineCode(n.value, place, report);
    case "image":
      if (n.title) report.droppedMarks = true;
      return [{ type: "html", value: imageSource(n, place === "cell") }];
    case "link":
      return link(n, place, report);
    case "emphasis":
    case "strong":
      return hoistEdges({ ...n, children: phrasing(n.children, place, report) });
    default:
      // A mark PMD has no syntax for (strikethrough, a footnote reference)
      // is written as its plain text.
      report.droppedMarks = true;
      if ("children" in n) return phrasing(n.children as PhrasingContent[], place, report);
      if ("value" in n && typeof n.value === "string") return [{ type: "text", value: n.value }];
      return [];
  }
}

function phrasing(
  nodes: PhrasingContent[],
  place: Place,
  report: NormalizeReport,
): PhrasingContent[] {
  const out = nodes.flatMap((n) => one(n, place, report));
  // An inline directive only starts at a `:` that does not follow a letter,
  // digit or colon (SPEC 3.3); one that now does is read, and so kept, as text.
  return out.map((n, k) => {
    const prev = out[k - 1];
    const glued = prev?.type === "text" && /[A-Za-z0-9:]$/.test(prev.value);
    if (n.type !== "html" || !n.value.startsWith(":") || !glued) return n;
    report.droppedMarks = true;
    return { type: "text", value: n.value };
  });
}

function isEdgeBlank(n: PhrasingContent): boolean {
  return n.type === "break" || (n.type === "text" && n.value.trim() === "");
}

/** Edge whitespace and hard breaks of a block are not written (`writeParagraph` trims). */
function trimEdges(nodes: PhrasingContent[]): PhrasingContent[] {
  const out = [...nodes];
  while (out.length > 0 && isEdgeBlank(out[0])) out.shift();
  while (out.length > 0 && isEdgeBlank(out[out.length - 1])) out.pop();
  const first = out[0];
  if (first?.type === "text") out[0] = { ...first, value: first.value.trimStart() };
  const last = out[out.length - 1];
  if (last?.type === "text") out[out.length - 1] = { ...last, value: last.value.trimEnd() };
  // The reader drops spaces before a hard break, and a line after one starts
  // without indentation.
  return out.map((n, k) => {
    if (n.type !== "text") return n;
    let value = n.value;
    if (out[k + 1]?.type === "break") value = value.replace(/[ \t]+$/, "");
    if (out[k - 1]?.type === "break") value = value.replace(/^[ \t]+/, "");
    return value === n.value ? n : { ...n, value };
  });
}

/**
 * A heading's attribute blocks (`{#id}`, raw runs) are written last, after the
 * trimmed text and one space (`writeHeading`), since text after one would make
 * it heading text; text typed after one moves before it.
 */
function headingChildren(nodes: PhrasingContent[], report: NormalizeReport): PhrasingContent[] {
  const all = trimEdges(phrasing(nodes, "line", report));
  const attrs = all.filter((c) => c.type === "html" && c.value.startsWith("{"));
  if (attrs.length === 0) return all;
  const prose = trimEdges(all.filter((c) => !attrs.includes(c)));
  const tail: PhrasingContent[] = attrs.flatMap((a, k) =>
    k === 0 ? [a] : [{ type: "text", value: " " }, a],
  );
  return prose.length === 0 ? tail : [...prose, { type: "text", value: " " }, ...tail];
}

function taskAsText(item: ListItem, report: NormalizeReport): ListItem {
  if (typeof item.checked !== "boolean") return item;
  report.tasksAsText = true;
  const box: PhrasingContent = { type: "text", value: item.checked ? "[x] " : "[ ] " };
  const [first, ...rest] = item.children;
  const children =
    first?.type === "paragraph"
      ? [{ ...first, children: [box, ...first.children] }, ...rest]
      : [
          { type: "paragraph", children: [{ ...box, value: box.value.trimEnd() }] } as Paragraph,
          ...item.children,
        ];
  return { ...item, checked: null, children };
}

function block<T extends Nodes>(node: T, report: NormalizeReport): T | null {
  if (node.type === "paragraph") {
    const children = trimEdges(phrasing(node.children, "para", report));
    return children.length === 0 ? null : ({ ...node, children } as T);
  }
  if (node.type === "heading")
    return { ...node, children: headingChildren(node.children, report) } as T;
  if (node.type === "tableCell") {
    return { ...node, children: trimEdges(phrasing(node.children, "cell", report)) } as T;
  }
  if (node.type === "listItem") {
    const item = taskAsText(node, report);
    return { ...item, children: blocks(item.children, report) } as T;
  }
  if (node.type === "code" && !node.lang && node.meta) {
    // Meta with no language would be written where the language goes.
    report.droppedMarks = true;
    return { ...node, meta: null } as T;
  }
  if ("children" in node) {
    const children = blocks(node.children as Nodes[], report);
    // A quote or list left with nothing in it writes no lines at all.
    if (children.length === 0 && (node.type === "blockquote" || node.type === "list")) return null;
    return { ...node, children } as T;
  }
  return node;
}

function blocks<T extends Nodes>(nodes: T[], report: NormalizeReport): T[] {
  const out: T[] = [];
  for (const n of nodes) {
    const b = block(n, report);
    if (b) out.push(b);
  }
  return out;
}

export function normalizeForPmd(root: Root): { root: Root; report: NormalizeReport } {
  const report: NormalizeReport = { droppedMarks: false, tasksAsText: false };
  return { root: { ...root, children: blocks(root.children, report) }, report };
}

/**
 * Normalize each block on its own, keeping a block that normalization would
 * drop, so the result lines up one-for-one with the blocks read from disk.
 * Used for the disk side of matching: an untouched block whose source has,
 * say, trailing whitespace must still match its normalized edited twin.
 */
export function normalizeEach(nodes: RootContent[]): RootContent[] {
  const report: NormalizeReport = { droppedMarks: false, tasksAsText: false };
  return nodes.map((n) => block(n, report) ?? n);
}

const INLINE_PARENTS = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "emphasis",
  "strong",
  "link",
  "delete",
]);

/** A node's text: inline content run together, blocks separated by a space. */
function signatureOf(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; value?: unknown; children?: unknown[] };
  // Code and raw runs are marked, so text that moved into or out of a code
  // block, or a raw run (a directive, a form field) read back as plain text,
  // differs.
  if (n.type === "code" && typeof n.value === "string") {
    return `\u0001${(n as { lang?: string }).lang ?? ""}\u0002${n.value}\u0001`;
  }
  if (n.type === "html" && typeof n.value === "string") return `\u0003${n.value}\u0003`;
  if (typeof n.value === "string") return n.value;
  if (!Array.isArray(n.children)) return "";
  return n.children.map(signatureOf).join(INLINE_PARENTS.has(n.type ?? "") ? "" : " ");
}

/**
 * The words of a body, whitespace collapsed, with code blocks marked. Two
 * bodies with the same signature hold the same text in the same places, even
 * if their block structure differs (two lists merged into one, say).
 */
export function textSignature(nodes: RootContent[]): string {
  return nodes.map(signatureOf).join(" ").replace(/\s+/g, " ").trim();
}
