import * as Y from "yjs";

/** Marks the editor offers on a `.md` that Markdown has no way to write: a save leaves them out. */
const UNWRITTEN = new Set(["underline", "highlight", "superscript", "subscript"]);

/** What a document on screen holds that a Markdown save drops, with no sign in the text. */
export interface Unwritten {
  /** Paragraphs, headings, and cells with a mark from {@link UNWRITTEN}. */
  marks: number;
  /** Table cells merged from several, which are written as one and empty ones. */
  mergedCells: number;
}

export function countUnwritten(doc: Y.Doc): Unwritten {
  const found: Unwritten = { marks: 0, mergedCells: 0 };
  const walk = (node: Y.XmlFragment | Y.XmlText): void => {
    if (node instanceof Y.XmlText) {
      if (hasUnwritten(node)) found.marks++;
      return;
    }
    if (node instanceof Y.XmlElement && isMerged(node)) found.mergedCells++;
    for (const child of node.toArray()) if (!(child instanceof Y.XmlHook)) walk(child);
  };
  walk(doc.getXmlFragment("default"));
  return found;
}

const isMerged = (node: Y.XmlElement): boolean =>
  ["colspan", "rowspan"].some((name) => Number(node.getAttribute(name) ?? 1) > 1);

/** y-prosemirror names a mark that overlaps itself `<name>--<hash>`. */
const hasUnwritten = (text: Y.XmlText): boolean =>
  text
    .toDelta()
    .some((run: { attributes?: Record<string, unknown> }) =>
      Object.keys(run.attributes ?? {}).some((key) => UNWRITTEN.has(key.split("--")[0])),
    );
