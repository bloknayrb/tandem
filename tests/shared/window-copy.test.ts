/** #2837: whether throwing a window's copy away would lose any of its text. */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Y_MAP_AWARENESS } from "../../src/shared/constants.js";
import { withBrowser, withInternal } from "../../src/shared/origins.js";
import { bodyHoldsAll } from "../../src/shared/window-copy.js";

function paragraph(text: string): Y.XmlElement {
  const block = new Y.XmlElement("paragraph");
  block.insert(0, [new Y.XmlText(text)]);
  return block;
}
function docOf(...texts: string[]): Y.Doc {
  const doc = new Y.Doc();
  withInternal(doc, () => doc.getXmlFragment("default").insert(0, texts.map(paragraph)));
  return doc;
}
function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}
const textAt = (doc: Y.Doc, i: number) =>
  (doc.getXmlFragment("default").get(i) as Y.XmlElement).get(0) as Y.XmlText;

describe("bodyHoldsAll", () => {
  it("is true for the same document, and for one that has only gained text", () => {
    const live = docOf("one", "two");
    const copy = copyOf(live);
    expect(bodyHoldsAll(live, copy)).toBe(true);
    withInternal(live, () => textAt(live, 0).insert(3, " more"));
    expect(bodyHoldsAll(live, copy)).toBe(true);
  });

  it("is false for text typed only in the copy", () => {
    const live = docOf("one", "two");
    const copy = copyOf(live);
    withBrowser(copy, () => textAt(copy, 1).insert(1, "XX"));
    expect(bodyHoldsAll(live, copy)).toBe(false);
  });

  it("is false for text typed inside a block the live document has deleted", () => {
    const live = docOf("one", "two");
    const copy = copyOf(live);
    withBrowser(copy, () => textAt(copy, 1).insert(3, " typed"));
    withInternal(live, () => live.getXmlFragment("default").delete(1, 1));
    // What makes this a trap: merged, the words are gone without a trace.
    const merged = copyOf(live);
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(copy));
    expect(merged.getXmlFragment("default").toString()).toBe(
      live.getXmlFragment("default").toString(),
    );
    expect(bodyHoldsAll(live, copy)).toBe(false);
  });

  it("is false when the live body was read again from the file", () => {
    const live = docOf("one", "two");
    const copy = copyOf(live);
    withInternal(live, () => {
      const body = live.getXmlFragment("default");
      body.delete(0, body.length);
      body.insert(0, [paragraph("one"), paragraph("two")]);
    });
    expect(bodyHoldsAll(live, copy)).toBe(false);
  });

  it("is false for text deleted only in the copy", () => {
    const live = docOf("one", "two");
    const copy = copyOf(live);
    withBrowser(copy, () => textAt(copy, 0).delete(1, 1));
    expect(bodyHoldsAll(live, copy)).toBe(false);
  });

  it("does not look at anything outside the body", () => {
    const live = docOf("one");
    const copy = copyOf(live);
    withBrowser(copy, () => copy.getMap(Y_MAP_AWARENESS).set("selection", { from: 1, to: 2 }));
    expect(bodyHoldsAll(live, copy)).toBe(true);
  });
});
