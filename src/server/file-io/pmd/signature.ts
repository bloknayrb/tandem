/** A body's text in one string, for telling whether a save kept all of it. */
import type { RootContent } from "mdast";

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
  // A code span too: the same characters as plain text are a lost mark.
  if (n.type === "inlineCode" && typeof n.value === "string") return `\u0007${n.value}\u0007`;
  if (typeof n.value === "string") return n.value;
  if (!Array.isArray(n.children)) return "";
  const inner = n.children.map(signatureOf).join(INLINE_PARENTS.has(n.type ?? "") ? "" : " ");
  return wrapSignature(n, inner);
}

/**
 * A list item and a quote bound their content, so a paragraph that moved
 * into or out of one (an un-indented line joining the item above) differs;
 * any other node is wrapped in its marks.
 */
function wrapSignature(n: { type?: string }, inner: string): string {
  if (n.type === "blockquote") return `\u000e${inner}\u000f`;
  if (n.type === "listItem") {
    // A box, ticked or not, is part of what the item holds.
    const checked = (n as { checked?: boolean | null }).checked;
    return `\u000e${checked == null ? "" : checked ? "\u0010x" : "\u0010 "}${inner}\u000f`;
  }
  return `${markOf(n)}${inner}${markOf(n)}`;
}

/**
 * Marks that must survive a reshape: emphasis, strong, struck text, a link and its URL, a
 * heading and its depth. Only how blocks are split or joined may differ.
 * Bulleted vs numbered is left out: whether two touching lists of different
 * kinds join is the reader's call, the same kind of change as any list merge.
 */
function markOf(n: { type?: string }): string {
  switch (n.type) {
    case "emphasis":
      return "\u0004e";
    case "strong":
      return "\u0004s";
    case "delete":
      return "\u0004d";
    case "link": {
      const l = n as { url?: string; title?: string | null };
      return `\u0005${l.url ?? ""}\u0007${l.title ?? ""}\u0005`;
    }
    case "heading":
      return `\u0006${(n as { depth?: number }).depth ?? 0}`;
    default:
      return "";
  }
}

/**
 * The words of a body, whitespace collapsed, with code blocks, raw runs and
 * inline marks (`markOf`) marked. Two
 * bodies with the same signature hold the same text in the same places, even
 * if their block structure differs (two lists merged into one, say).
 */
export function textSignature(nodes: RootContent[]): string {
  return nodes.map(signatureOf).join(" ").replace(/\s+/g, " ").trim();
}
