/**
 * `pmAnchorLookup`: the per-pass index must answer exactly what the per-anchor
 * walk answers.
 *
 * The walk (`xmlTextIndexToPmPos`) is the fixed point: it is what every client
 * consumer used before the index, and single lookups still use it. A loop over
 * annotations now passes one lookup, which walks twice and then reads a map, so
 * a difference between the two would move decorations, margin cards and the
 * text an Accept replaces, and no other test would say which.
 *
 * Real Y.Docs through `loadMarkdown` and real ProseMirror nodes through the
 * production schema, as in `suggestion-hardbreak-range.test.ts`, because the
 * thing under test is the correspondence between the two.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  annotationToPmRange,
  pmAnchorLookup,
  relRangeToPmPositions,
} from "../../src/client/positions";
import { loadMarkdown } from "../../src/server/file-io/markdown";
import { anchoredRange } from "../../src/server/positions";
import type { RelativeRange, SerializedRelPos } from "../../src/shared/positions/index.js";
import type { Annotation } from "../../src/shared/types";
import { off } from "../helpers/positions";
import { productionSchema, yDocToPmNode } from "./editor-roundtrip-harness.js";

const FIXTURES: Record<string, string> = {
  "plain paragraphs": "One.\n\nTwo two.\n\nThree three three.\n",
  headings: "# Title\n\nIntro.\n\n## Part\n\nBody text here.\n\n### Deep\n\nEnd.\n",
  "nested lists":
    "- one\n- two\n  - two a\n  - two b\n    1. deep one\n    2. deep two\n- three\n\nAfter the list.\n",
  "blockquote with a list": "> quoted line\n>\n> - item in quote\n> - second\n\nPlain after.\n",
  "hard breaks": "first line  \nsecond line  \nthird line\n\nnext paragraph\n",
  "code and rule": "Before.\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\n---\n\nAfter.\n",
  table: "| a | b |\n| - | - |\n| one | two |\n| three | four |\n\nTail.\n",
  "empty blocks": "A\n\n\n\nB\n\n- \n- x\n",
  "inline marks": "Some **bold** and *italic* and `code` and [a link](https://example.com) here.\n",
};

function pair(markdown: string) {
  const ydoc = new Y.Doc();
  loadMarkdown(ydoc, markdown);
  return { ydoc, pmDoc: yDocToPmNode(ydoc, productionSchema()) };
}

function rel(type: Y.XmlFragment | Y.XmlText, index: number, assoc = 0): SerializedRelPos {
  return Y.relativePositionToJSON(
    Y.createRelativePositionFromTypeIndex(type, index, assoc),
  ) as SerializedRelPos;
}

/** A position at every index and both sides of every type in the body, the body included. */
function everyPosition(ydoc: Y.Doc): SerializedRelPos[] {
  const out: SerializedRelPos[] = [];
  const visit = (type: Y.XmlFragment | Y.XmlText) => {
    for (let index = 0; index <= type.length; index++) {
      out.push(rel(type, index, 0), rel(type, index, -1));
    }
    if (type instanceof Y.XmlText) return;
    for (const child of type.toArray()) visit(child as Y.XmlElement | Y.XmlText);
  };
  visit(ydoc.getXmlFragment("default"));
  return out;
}

/** A lookup already past its two walks, so every answer comes from the index. */
function indexedLookup(ydoc: Y.Doc, pmDoc: ReturnType<typeof yDocToPmNode>) {
  const lookup = pmAnchorLookup(ydoc, pmDoc);
  const body = ydoc.getXmlFragment("default");
  for (let i = 0; i < 3; i++)
    lookup({ type: body as unknown as Y.AbstractType<unknown>, index: 0 });
  return lookup;
}

afterEach(() => vi.restoreAllMocks());

describe("pmAnchorLookup answers what the walk answers", () => {
  for (const [name, markdown] of Object.entries(FIXTURES)) {
    it(`${name}: every position of every type, from the index and from the first two walks`, () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { ydoc, pmDoc } = pair(markdown);
      const positions = everyPosition(ydoc);
      const indexed = indexedLookup(ydoc, pmDoc);
      let hits = 0;
      for (const [i, pos] of positions.entries()) {
        const range: RelativeRange = { fromRel: pos, toRel: pos };
        const walked = relRangeToPmPositions(ydoc, pmDoc, range);
        expect(relRangeToPmPositions(ydoc, pmDoc, range, indexed), `position ${i}`).toEqual(walked);
        // A fresh lookup's first two answers are walks: same again.
        const fresh = pmAnchorLookup(ydoc, pmDoc);
        expect(relRangeToPmPositions(ydoc, pmDoc, range, fresh), `position ${i}`).toEqual(walked);
        if (walked) hits += 1;
      }
      // Not vacuous: text positions resolved, element and body positions did not.
      expect(hits).toBeGreaterThan(4);
      expect(hits).toBeLessThan(positions.length);
    });
  }

  it("a text outside the body and a deleted text resolve to null either way", () => {
    const { ydoc, pmDoc } = pair(FIXTURES.headings);
    const stray = new Y.XmlText();
    ydoc.getXmlFragment("other").insert(0, [stray]);
    stray.insert(0, "elsewhere");
    const body = ydoc.getXmlFragment("default");
    const doomed = new Y.XmlElement("paragraph");
    body.insert(body.length, [doomed]);
    const doomedText = new Y.XmlText();
    doomed.insert(0, [doomedText]);
    doomedText.insert(0, "going");
    const positions = [rel(stray, 3), rel(doomedText, 2)];
    body.delete(body.length - 1, 1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const indexed = indexedLookup(ydoc, pmDoc);
    for (const pos of positions) {
      const range = { fromRel: pos, toRel: pos };
      expect(relRangeToPmPositions(ydoc, pmDoc, range)).toBeNull();
      expect(relRangeToPmPositions(ydoc, pmDoc, range, indexed)).toBeNull();
    }
  });

  it("a ProseMirror document that does not match the Y.Doc gets the same answers, right or wrong", () => {
    // The pairing rules (children by index up to the shorter side, the clamp to
    // the PM block's length) decide what a mismatched pair answers. The index
    // must reproduce them, not improve on them.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const names = Object.keys(FIXTURES);
    let compared = 0;
    let resolved = 0;
    for (const yName of names) {
      for (const pmName of names) {
        if (yName === pmName) continue;
        const { ydoc } = pair(FIXTURES[yName]);
        const { pmDoc } = pair(FIXTURES[pmName]);
        const indexed = indexedLookup(ydoc, pmDoc);
        for (const pos of everyPosition(ydoc)) {
          const range = { fromRel: pos, toRel: pos };
          const walked = relRangeToPmPositions(ydoc, pmDoc, range);
          expect(
            relRangeToPmPositions(ydoc, pmDoc, range, indexed),
            `${yName} on ${pmName}`,
          ).toEqual(walked);
          compared += 1;
          if (walked) resolved += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(resolved).toBeGreaterThan(100);
  });

  it("warns about a mismatched pair once per build, not once per lookup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ydoc } = pair(FIXTURES["nested lists"]);
    // A list paired with a plain paragraph: the child counts differ.
    const { pmDoc } = pair("- only\n\nAfter the list.\n");
    const positions = everyPosition(ydoc);
    const lookup = indexedLookup(ydoc, pmDoc);
    const afterBuild = warn.mock.calls.length;
    expect(afterBuild).toBeGreaterThan(0);
    for (const pos of positions)
      relRangeToPmPositions(ydoc, pmDoc, { fromRel: pos, toRel: pos }, lookup);
    expect(warn.mock.calls.length).toBe(afterBuild);
  });
});

describe("a pass over many annotations walks the document a fixed number of times", () => {
  function annotations(ydoc: Y.Doc, text: string, count: number): Annotation[] {
    const out: Annotation[] = [];
    for (let k = 0; k < count; k++) {
      const at = text.indexOf("word", Math.floor((text.length * k) / count));
      const anchored = anchoredRange(ydoc, off(at), off(at + 4));
      if (!anchored.ok || !anchored.fullyAnchored) throw new Error(`no anchor at ${at}`);
      out.push({
        id: `a${k}`,
        type: "comment",
        author: "user",
        status: "pending",
        content: "c",
        timestamp: 0,
        range: anchored.range,
        relRange: anchored.relRange,
      } as Annotation);
    }
    return out;
  }

  function bodyWalks(ydoc: Y.Doc, run: () => void): number {
    const body = ydoc.getXmlFragment("default");
    const proto = Y.XmlFragment.prototype as unknown as { toArray: () => unknown[] };
    const original = proto.toArray;
    let walks = 0;
    proto.toArray = function (this: unknown) {
      if (this === body) walks += 1;
      return original.call(this);
    };
    try {
      run();
    } finally {
      proto.toArray = original;
    }
    return walks;
  }

  it("with one lookup: two walks and one build, whatever the count; without: two walks each", () => {
    const paragraphs = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} word word word.`);
    const { ydoc, pmDoc } = pair(`${paragraphs.join("\n\n")}\n`);
    const text = paragraphs.join("\n");
    for (const count of [1, 2, 10, 150]) {
      const anns = annotations(ydoc, text, count);
      const plain: unknown[] = [];
      const batched: unknown[] = [];
      const plainWalks = bodyWalks(ydoc, () => {
        for (const ann of anns) plain.push(annotationToPmRange(ann, pmDoc, ydoc));
      });
      const batchedWalks = bodyWalks(ydoc, () => {
        const lookup = pmAnchorLookup(ydoc, pmDoc);
        for (const ann of anns) batched.push(annotationToPmRange(ann, pmDoc, ydoc, lookup));
      });
      expect(batched, `${count} annotations`).toEqual(plain);
      expect(plain.every((r) => (r as { method: string }).method === "rel")).toBe(true);
      expect(plainWalks, `${count} annotations`).toBe(count * 2);
      expect(batchedWalks, `${count} annotations`).toBe(Math.min(count * 2, 3));
    }
  });
});
