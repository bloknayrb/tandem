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
import type { ListItem, Nodes, Paragraph, PhrasingContent, Root } from "mdast";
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
function hoistEdges(mark: PhrasingContent & { children: PhrasingContent[] }): PhrasingContent[] {
  const kids = [...mark.children];
  let lead = "";
  let tail = "";
  const first = kids[0];
  if (first?.type === "text") {
    lead = /^\s*/.exec(first.value)?.[0] ?? "";
    kids[0] = { ...first, value: first.value.slice(lead.length) };
  }
  const last = kids[kids.length - 1];
  if (last?.type === "text") {
    tail = /\s*$/.exec(last.value)?.[0] ?? "";
    kids[kids.length - 1] = {
      ...last,
      value: last.value.slice(0, last.value.length - tail.length),
    };
  }
  const inner = kids.filter((k) => !(k.type === "text" && k.value === ""));
  const out: PhrasingContent[] = [];
  if (lead) out.push({ type: "text", value: lead });
  if (inner.length > 0) out.push({ ...mark, children: inner } as PhrasingContent);
  if (tail) out.push({ type: "text", value: tail });
  return out;
}

function inlineCode(value: string, place: Place, report: NormalizeReport): PhrasingContent[] {
  const v = value.replace(/\n/g, " ");
  if (v === "") return [];
  // A code span cannot start or end with a backtick (it would join the fence),
  // and a `|` in one would split a table cell: such code is written as text.
  if (/^`|`$/.test(v) || (place === "cell" && v.includes("|"))) {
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
      return [{ type: "html", value: imageSource(n) }];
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
  return nodes.flatMap((n) => one(n, place, report));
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
  // A line after a hard break starts without indentation.
  return out.map((n, k) =>
    n.type === "text" && out[k - 1]?.type === "break"
      ? { ...n, value: n.value.replace(/^[ \t]+/, "") }
      : n,
  );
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
  if (node.type === "heading" || node.type === "tableCell") {
    const place = node.type === "heading" ? "line" : "cell";
    return { ...node, children: trimEdges(phrasing(node.children, place, report)) } as T;
  }
  if (node.type === "listItem") {
    const item = taskAsText(node, report);
    return { ...item, children: blocks(item.children, report) } as T;
  }
  if ("children" in node) {
    return { ...node, children: blocks(node.children as Nodes[], report) } as T;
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
