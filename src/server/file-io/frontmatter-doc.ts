import type { Root, RootContent } from "mdast";
import * as Y from "yjs";
import { isFrontmatterSource } from "../../shared/frontmatter.js";
import { withMcp } from "../../shared/origins.js";
import { getElementText, getHeadingPrefixLength } from "../mcp/document-model.js";
import {
  appendMdast,
  FRONTMATTER_ATTR,
  MARKDOWN_HTML_ATTR,
  MARKDOWN_RAW_ATTR,
} from "./mdast-ydoc.js";

/**
 * A file's front matter stays front matter through what the server writes: the
 * AI's edits and suggestions, and content it appends. The editor's half is
 * `src/client/editor/extensions/frontmatter-guard.ts`, the save's is
 * `guardFirstLine` in `markdown.ts`.
 *
 * Front matter counts only as the first thing in a file, between its fences,
 * and the document holds it as one raw paragraph (`FRONTMATTER_ATTR`), so any
 * text put against a fence used to be saved there and end it.
 */

const RAW_ATTRS = [MARKDOWN_HTML_ATTR, MARKDOWN_RAW_ATTR, FRONTMATTER_ATTR];

/** The document's front matter: its block and source, or null when it has none that reads as it. */
export function frontmatterOf(ydoc: Y.Doc): { el: Y.XmlElement; text: string } | null {
  const el = ydoc.getXmlFragment("default").get(0);
  if (!(el instanceof Y.XmlElement) || !el.getAttribute(FRONTMATTER_ATTR)) return null;
  const text = getElementText(el);
  return isFrontmatterSource(text) ? { el, text } : null;
}

/** What replacing a range does to the front matter. Call `finish` in the edit's own transaction, after writing. */
export type FrontmatterEdit =
  /** Nothing: there is none, the range is below it, or it stays valid. */
  | { kind: "ok"; finish: () => void }
  /** It goes, whole. */
  | { kind: "removes"; finish: () => void }
  /** It would be left broken. */
  | { kind: "refused"; message: string };

const UNTOUCHED = { kind: "ok", finish: () => {} } as const;

/**
 * Judge replacing flat `[from, to)` with `newText`. Call it before any write.
 *
 * The block is the document's first and has no flat prefix, so its flat
 * offsets are the offsets in its source. A block that is already broken is not
 * judged: the edit may be the one that mends it.
 *
 * `deferred` is a suggestion, written later by the editor's Accept, which
 * can't take the line break after the block along.
 */
export function judgeFrontmatterEdit(
  ydoc: Y.Doc,
  from: number,
  to: number,
  newText: string,
  { deferred = false } = {},
): FrontmatterEdit {
  const front = frontmatterOf(ydoc);
  if (!front) return UNTOUCHED;
  const end = front.text.length;
  if (from > end) return UNTOUCHED;
  if (to <= end && isFrontmatterSource(front.text.slice(0, from) + newText + front.text.slice(to)))
    return UNTOUCHED;
  const next = ydoc.getXmlFragment("default").get(1);
  // Up to the next block's start, that block's text moves into this one, which is
  // a paragraph: a code block or a list would lose what it is.
  const takesNext =
    to === end + 1 && !deferred && next instanceof Y.XmlElement && next.nodeName === "paragraph";
  if (newText === "" && from === 0 && (to === end || takesNext)) {
    const kept = RAW_ATTRS.map((attr) => (takesNext ? next.getAttribute(attr) : undefined));
    return {
      kind: "removes",
      finish: () =>
        withMcp(ydoc, () => {
          RAW_ATTRS.forEach((attr, i) => {
            if (kept[i]) front.el.setAttribute(attr, kept[i]);
            else front.el.removeAttribute(attr);
          });
        }),
    };
  }
  return { kind: "refused", message: deferred ? SUGGESTION_REFUSED : editRefused(end, next) };
}

/** For a suggestion: its author quotes text, and a local model has no offsets to aim with. */
const SUGGESTION_REFUSED =
  "The document starts with front matter (its properties), and this suggestion would break it. " +
  "Quote only text between its two fences, and leave both fence lines out. To suggest body " +
  "text, quote text below the front matter.";

function editRefused(end: number, next: unknown): string {
  // The first place in the next block that takes text: after a heading's `# `.
  const below = end + 1 + (next instanceof Y.XmlElement ? getHeadingPrefixLength(next) : 0);
  return (
    `The document starts with front matter (its properties, at [0, ${end})), and this would ` +
    "break it. Change only the lines between its two fences and leave both fences as they are. " +
    `To add body text, ${next ? `insert at ${below} or later, or ` : ""}use ` +
    `tandem_appendContent. To remove the front matter, replace [0, ${end}) with an empty string.`
  );
}

const isFrontmatterNode = (node: RootContent | undefined): boolean =>
  !!node && (node.type === "yaml" || (node.type as string) === "toml");

/**
 * `tree` for a place that is not the top of a file, where `---` opens no front
 * matter: a leading block becomes a code block of its own language, so its lines
 * are kept as written. The fences go: the code block's take their place.
 */
export function withoutFrontmatter(tree: Root): Root {
  const [first, ...rest] = tree.children;
  if (!isFrontmatterNode(first)) return tree;
  const { type, value } = first as { type: string; value: string };
  return { ...tree, children: [{ type: "code", lang: type, value }, ...rest] };
}

/**
 * The index of the first block `appendMarkdownTree` will add; what is there
 * already from that index on is replaced. Front matter takes the place of a still
 * empty document's one paragraph.
 */
export function appendStart(doc: Y.Doc, tree: Root): number {
  const fragment = doc.getXmlFragment("default");
  const only = fragment.length === 1 ? fragment.get(0) : null;
  const empty =
    only instanceof Y.XmlElement && only.nodeName === "paragraph" && getElementText(only) === "";
  return empty && isFrontmatterNode(tree.children[0]) ? 0 : fragment.length;
}

/** Append parsed Markdown. Its front matter counts only when the document is still empty. */
export function appendMarkdownTree(doc: Y.Doc, tree: Root): void {
  const fragment = doc.getXmlFragment("default");
  const start = appendStart(doc, tree);
  if (start < fragment.length) fragment.delete(start, fragment.length - start);
  appendMdast(doc, start === 0 ? tree : withoutFrontmatter(tree));
}
