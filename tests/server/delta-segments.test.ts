import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { type DeltaSegment, insertDeltaSegments } from "../../src/server/mcp/delta-segments.js";
import { withInternal } from "../../src/shared/origins.js";
import { insertPerRun } from "../helpers/per-run-writer.js";

function attached(): { doc: Y.Doc; text: Y.XmlText } {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const text = new Y.XmlText();
  const p = new Y.XmlElement("paragraph");
  withInternal(doc, () => {
    p.insert(0, [text]);
    doc.getXmlFragment("default").insert(0, [p]);
  });
  return { doc, text };
}

/** Keys in order, at every level: the order of a run's marks, or of a link's fields, means nothing. */
const sorted = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

/** Each character with its marks, so that only the content counts, not where runs are cut. */
function characters(text: Y.XmlText): string[] {
  return (text.toDelta() as DeltaSegment[]).flatMap(({ insert, attributes = {} }) => {
    const marks = JSON.stringify(attributes, sorted);
    if (typeof insert !== "string") return [`<${(insert as Y.XmlElement).nodeName}> ${marks}`];
    return insert.split("").map((c) => `${c} ${marks}`);
  });
}

/** A small repeatable generator: the same cases on every run. */
function random(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >>> 8) % n;
  };
}

const VALUES: Record<string, unknown[]> = {
  bold: [{}],
  italic: [{}],
  link: [{ href: "a" }, { href: "b" }, { href: "a", title: "t" }, { title: "t", href: "a" }],
};

function segmentsFrom(next: (n: number) => number): DeltaSegment[] {
  return Array.from({ length: 1 + next(7) }, () => {
    if (next(10) === 0) return { insert: new Y.XmlElement("hardBreak") };
    const attributes: Record<string, unknown> = {};
    for (const [name, values] of Object.entries(VALUES)) {
      if (next(2) === 0) attributes[name] = values[next(values.length)];
    }
    return { insert: "xyzw".slice(0, next(4)), attributes };
  });
}

describe("insertDeltaSegments", () => {
  it("gives the same text and marks as an insert per run, at any place in a marked text", () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const [now, before] = [insertDeltaSegments, insertPerRun].map((write) => {
        const next = random(seed);
        const { doc, text } = attached();
        withInternal(doc, () => {
          for (let round = 0; round < 3; round++) {
            write(text, segmentsFrom(next), next(text.length + 1));
            // Leaves deleted text and format items around for the next round.
            if (next(3) === 0 && text.length > 2) text.delete(next(text.length - 1), 1);
          }
        });
        return characters(text);
      });
      expect(now, `seed ${seed}`).toEqual(before);
    }
  });

  it("puts a position past the end at the end, without adding newlines", () => {
    const { doc, text } = attached();
    withInternal(doc, () => {
      insertDeltaSegments(text, [{ insert: "ab" }]);
      insertDeltaSegments(text, [{ insert: "X" }], 5);
    });
    expect(text.toString()).toBe("abX");
  });

  it("fills a text that is attached later, in order", () => {
    const doc = new Y.Doc();
    const p = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    insertDeltaSegments(text, [{ insert: "ab" }, { insert: "c", attributes: { bold: {} } }]);
    insertDeltaSegments(text, [{ insert: "d" }], 3);
    p.insert(0, [text]);
    withInternal(doc, () => doc.getXmlFragment("default").insert(0, [p]));
    expect(text.toDelta()).toEqual([
      { insert: "ab" },
      { insert: "c", attributes: { bold: {} } },
      { insert: "d" },
    ]);
  });

  it("joins neighbours with equal marks, over an empty run and another key order too", () => {
    const { doc, text } = attached();
    const link = { href: "u", title: "t" };
    withInternal(doc, () =>
      insertDeltaSegments(text, [
        { insert: "a", attributes: { link } },
        { insert: "", attributes: {} },
        { insert: "b", attributes: { link: { title: "t", href: "u" } } },
      ]),
    );
    expect(text.toDelta()).toEqual([{ insert: "ab", attributes: { link } }]);
  });

  it("stores a mark once over all the runs it spans", () => {
    const { doc, text } = attached();
    const link = { href: `https://example.com/${"q".repeat(10_000)}` };
    const runs = Array.from({ length: 500 }, (_, i) => ({
      insert: `w${i}`,
      attributes: i % 2 ? { link } : { link, bold: {} },
    }));
    withInternal(doc, () => insertDeltaSegments(text, runs));
    // The link's address is 10 KB: once, not 500 times.
    expect(Y.encodeStateAsUpdate(doc).length).toBeLessThan(40_000);
  });

  it("writes any number of runs in one pass, and one more per kind of mark that spans runs", () => {
    const { doc, text } = attached();
    const insert = vi.spyOn(Y.XmlText.prototype, "insert");
    const applyDelta = vi.spyOn(Y.XmlText.prototype, "applyDelta");
    const runs = Array.from({ length: 3000 }, (_, i) => ({
      insert: `w${i}`,
      attributes: { link: { href: String(i >> 1) }, ...(i % 2 ? { bold: {} } : {}) },
    }));
    withInternal(doc, () => insertDeltaSegments(text, runs));
    expect(insert).not.toHaveBeenCalled();
    expect(applyDelta).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});
