import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { withBrowser } from "../../src/shared/origins.js";
import { sizeIfOver, stateSizeOf } from "../../src/shared/yjs-state-size.js";

const exact = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc).byteLength;

/** Small deterministic generator, so a failure names a seed that reproduces it. */
function random(seed: number): (below: number) => number {
  let s = seed;
  return (below) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s % below;
  };
}

function randomEdit(doc: Y.Doc, r: (below: number) => number): void {
  const fragment = doc.getXmlFragment("default");
  const pick = () => fragment.get(r(fragment.length)) as Y.XmlElement;
  const kind = fragment.length === 0 ? 0 : r(6);
  if (kind <= 1) {
    const p = new Y.XmlElement("paragraph");
    fragment.insert(r(fragment.length + 1), [p]);
    const text = new Y.XmlText();
    p.insert(0, [text]);
    text.insert(0, "word ".repeat(r(30)));
  } else if (kind === 2) {
    fragment.delete(r(fragment.length), 1);
  } else if (kind === 3) {
    pick().setAttribute("level", String(r(6)));
  } else {
    const text = pick().get(0) as Y.XmlText;
    if (kind === 4 || text.length < 3) text.insert(r(text.length + 1), "é".repeat(1 + r(4)));
    else {
      const at = r(text.length - 1);
      if (r(2)) text.delete(at, 1);
      else text.format(at, 1, { bold: true });
    }
  }
}

describe("stateSizeOf", () => {
  it.each([1, 2, 3, 4, 5, 6])("never falls below the real size (seed %i)", (seed) => {
    const doc = new Y.Doc();
    const r = random(seed);
    const size = stateSizeOf(doc);
    for (let i = 0; i < 400; i++) {
      withBrowser(doc, () => {
        // Every fourth transaction is a large batch, the shape that merges
        // most inside one update and splits most in the document.
        for (let n = i % 4 === 0 ? 40 : 1; n > 0; n--) randomEdit(doc, r);
      });
      expect(size.upperBound()).toBeGreaterThanOrEqual(exact(doc));
    }
  });

  it("holds for one transaction that deletes every other character of a long run", () => {
    const doc = new Y.Doc();
    const text = doc.getText("t");
    withBrowser(doc, () => text.insert(0, "ab".repeat(5000)));
    const size = stateSizeOf(doc);
    withBrowser(doc, () => {
      for (let i = 4999; i >= 0; i--) text.delete(i * 2, 1);
    });
    expect(size.upperBound()).toBeGreaterThanOrEqual(exact(doc));
  });

  it("holds when those characters sit in the middle of a very long run", () => {
    const doc = new Y.Doc();
    const text = doc.getText("t");
    withBrowser(doc, () => text.insert(0, "x".repeat(3_000_000)));
    const size = stateSizeOf(doc);
    withBrowser(doc, () => {
      for (let i = 4999; i >= 0; i--) text.delete(2_900_000 + i * 2, 1);
    });
    expect(size.upperBound()).toBeGreaterThanOrEqual(exact(doc));
  });

  it("holds for an update from another copy of the document", () => {
    const remote = new Y.Doc();
    withBrowser(remote, () => remote.getText("t").insert(0, "x".repeat(20_000)));
    const doc = new Y.Doc();
    const size = stateSizeOf(doc);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    expect(size.upperBound()).toBeGreaterThanOrEqual(exact(doc));
  });
});

describe("sizeIfOver", () => {
  it("settles a loose bound by measuring, and answers with the real size", () => {
    const doc = new Y.Doc();
    stateSizeOf(doc);
    withBrowser(doc, () => doc.getText("t").insert(0, "x".repeat(1000)));
    expect(sizeIfOver(doc, 0, 1500)).toBeNull();
    expect(stateSizeOf(doc).upperBound()).toBe(exact(doc));
    expect(sizeIfOver(doc, 600, 1500)).toBe(exact(doc) + 600);
  });
});
