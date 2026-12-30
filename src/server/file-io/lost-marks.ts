import * as Y from "yjs";

/** Marks the editor offers on a `.md` that Markdown has no way to write: a save leaves them out. */
const UNWRITTEN = new Set(["underline", "highlight", "superscript", "subscript"]);

/** How many paragraphs, headings, and cells hold text with a mark a Markdown save drops. */
export function countUnwrittenMarks(doc: Y.Doc): number {
  let count = 0;
  const walk = (node: Y.XmlFragment | Y.XmlText): void => {
    if (node instanceof Y.XmlText) {
      if (hasUnwritten(node)) count++;
      return;
    }
    for (const child of node.toArray()) if (!(child instanceof Y.XmlHook)) walk(child);
  };
  walk(doc.getXmlFragment("default"));
  return count;
}

/** y-prosemirror names a mark that overlaps itself `<name>--<hash>`. */
const hasUnwritten = (text: Y.XmlText): boolean =>
  text
    .toDelta()
    .some((run: { attributes?: Record<string, unknown> }) =>
      Object.keys(run.attributes ?? {}).some((key) => UNWRITTEN.has(key.split("--")[0])),
    );
