/**
 * Bring an edited body to what PMD 0.1 can hold, before it is written and
 * before the read-back compares against it.
 *
 * The editor can produce things PMD has no syntax for, or writes in only one
 * way. Each is mapped to the form the file will read back as, so an ordinary
 * edit is saved rather than refused by the read-back check:
 *
 * - an empty paragraph, and a hard break at the edge of a paragraph: dropped
 *   (Markdown has no blank paragraph; a trailing `\` would read as a backslash);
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

function isBlank(n: PhrasingContent): boolean {
  return n.type === "break" || (n.type === "text" && n.value.trim() === "");
}

function trimBreaks(children: PhrasingContent[]): PhrasingContent[] {
  let start = 0;
  let end = children.length;
  while (start < end && children[start].type === "break") start++;
  while (end > start && children[end - 1].type === "break") end--;
  return children.slice(start, end);
}

function phrasing(nodes: PhrasingContent[], report: NormalizeReport): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const n of nodes) {
    if (n.type === "image") {
      if (n.title) report.droppedMarks = true;
      out.push({ type: "html", value: imageSource(n) });
    } else if (n.type === "link") {
      if (n.title) report.droppedMarks = true;
      const children = phrasing(n.children, report);
      if (n.url === "") out.push(...children);
      else out.push({ ...n, url: pmdUrl(n.url), title: null, children });
    } else if ("children" in n) {
      out.push({
        ...n,
        children: phrasing(n.children as PhrasingContent[], report),
      } as PhrasingContent);
    } else {
      out.push(n);
    }
  }
  return out;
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
    const children = trimBreaks(phrasing(node.children, report));
    return children.every(isBlank) ? null : ({ ...node, children } as T);
  }
  if (node.type === "heading" || node.type === "tableCell") {
    return { ...node, children: phrasing(node.children, report) } as T;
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
