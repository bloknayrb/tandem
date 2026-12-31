import type * as Y from "yjs";

/** Changes to each document's content since it was first asked about. */
const changeCounts = new WeakMap<Y.Doc, { n: number }>();

export function changesOf(doc: Y.Doc): number {
  let count = changeCounts.get(doc);
  if (!count) {
    const c = { n: 0 };
    changeCounts.set(doc, c);
    doc.getXmlFragment("default").observeDeep(() => {
      c.n++;
    });
    count = c;
  }
  return count.n;
}
