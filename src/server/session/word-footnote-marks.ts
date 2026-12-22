import * as Y from "yjs";
import { withInternal } from "../../shared/origins.js";
import { collectXmlTexts } from "../mcp/document-model.js";

/** The mark the removed Word importer put on a footnote's `[N]` text. */
const WORD_FOOTNOTE_MARK = "footnote-ref";

/**
 * Take the Word importer's footnote mark off a restored document's text.
 *
 * Word support is gone (ADR-060), so the editor's schema no longer has the
 * mark, and y-prosemirror deletes the whole `Y.XmlText` that carries a mark its
 * schema doesn't know. A Word upload that an older version saved in place as
 * Markdown can still hold it in its session, so it goes before a client syncs.
 * The text itself stays. A document without the mark opens no transaction.
 */
export function stripWordFootnoteMarks(doc: Y.Doc): void {
  const marked = doc
    .getXmlFragment("default")
    .toArray()
    .flatMap((node) => (node instanceof Y.XmlElement ? collectXmlTexts(node) : []))
    .map(({ xmlText }) => xmlText)
    .filter((text) =>
      text
        .toDelta()
        .some(
          (op: { attributes?: Record<string, unknown> }) => op.attributes?.[WORD_FOOTNOTE_MARK],
        ),
    );
  if (marked.length === 0) return;
  withInternal(doc, () => {
    for (const text of marked) text.format(0, text.length, { [WORD_FOOTNOTE_MARK]: null });
  });
}
