/**
 * The two sides of a `.pmd` compare, as Markdown text (`pmd-compare` in the
 * parse worker): the document as it is in the editor, and the file on disk.
 *
 * Both go through the form a save compares them in, then the same writer. What
 * a save drops or spells its own way (a space at a paragraph's end, an empty
 * paragraph, a bold that starts with a space) is therefore no difference, and
 * a document just saved compares equal to its file.
 */
import type { Root, RootContent } from "mdast";
import * as Y from "yjs";
import { withInternal } from "../../../shared/origins.js";
import { saveMarkdown } from "../markdown.js";
import { mdastToYDoc } from "../mdast-ydoc.js";
import { bodyText, parseContainer } from "./container.js";
import { PmdFileError } from "./file.js";
import { normalizedDisk } from "./normalize.js";
import { normalizedEdit } from "./save.js";
import { trimLines } from "./trim-lines.js";

/** Through a Y.Doc, as the editor holds both sides: the mapping settles their spelling. */
function textOf(children: RootContent[]): string {
  for (const node of children) trimLines(node);
  const doc = new Y.Doc();
  try {
    // A scratch doc no one observes, but every Y.Doc write is origin-tagged.
    withInternal(doc, () => mdastToYDoc(doc, { type: "root", children } as Root));
    return saveMarkdown(doc, { math: false }); // SPEC has no math: `$*a*$` is text.
  } finally {
    doc.destroy();
  }
}

export function comparableTexts(
  diskText: string,
  edited: Root,
): { current: string; other: string } {
  const parsed = parseContainer(diskText);
  if (!parsed.ok) throw new PmdFileError(parsed.error);
  const diskBody = bodyText(parsed.container);
  const { closedRoot, reads } = normalizedEdit(diskBody, edited);
  return {
    current: textOf(closedRoot.children),
    other: textOf(normalizedDisk(diskBody, reads)),
  };
}
