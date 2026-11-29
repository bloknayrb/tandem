import * as Y from "yjs";

// Split out of `document-model.ts` (which re-exports `populateYDoc`, as does
// `document.ts`) to keep that file under its size ceiling.

/** Insert text content into a Y.Doc's XmlFragment as paragraphs */
export function populateYDoc(doc: Y.Doc, text: string): void {
  const fragment = doc.getXmlFragment("default");

  if (fragment.length > 0) {
    fragment.delete(0, fragment.length);
  }

  if (text === "") return;

  // One batch insert, never one per line (#2610). `Y.XmlFragment` keeps no
  // search marker, so `typeListInsertGenerics` walks the list from its start on
  // every indexed insert: per-line `insert(fragment.length, …)` made an L-line
  // file cost Θ(L²) (100k lines: 71 s). The batch integrates the same items, in
  // the same order, with the same origins and clocks as the per-line loop did,
  // so the Y.Doc update is byte-identical — the same shape `insertBlocks` in
  // `file-io/mdast-ydoc.ts` uses. Index 0 is right because the fragment was just
  // emptied; pinned by `tests/server/file-io/populate-equivalence.test.ts`.
  fragment.insert(0, text.split("\n").map(lineToBlock));
}

function lineToBlock(line: string): Y.XmlElement {
  if (line === "") {
    const empty = new Y.XmlElement("paragraph");
    empty.insert(0, [new Y.XmlText("")]);
    return empty;
  }

  let element: Y.XmlElement;

  if (line.startsWith("### ")) {
    element = new Y.XmlElement("heading");
    element.setAttribute("level", 3 as any);
    element.insert(0, [new Y.XmlText(line.slice(4))]);
  } else if (line.startsWith("## ")) {
    element = new Y.XmlElement("heading");
    element.setAttribute("level", 2 as any);
    element.insert(0, [new Y.XmlText(line.slice(3))]);
  } else if (line.startsWith("# ")) {
    element = new Y.XmlElement("heading");
    element.setAttribute("level", 1 as any);
    element.insert(0, [new Y.XmlText(line.slice(2))]);
  } else {
    element = new Y.XmlElement("paragraph");
    element.insert(0, [new Y.XmlText(line)]);
  }

  return element;
}
