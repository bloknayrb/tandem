import { describe, expect, it } from "vitest";
import {
  anchorsToStore,
  readPlaces,
  withoutAnchorText,
} from "../../../src/server/annotations/anchor-text.js";
import { extractText } from "../../../src/server/mcp/document-model.js";
import { annRecord } from "../../helpers/annotation-fixtures.js";
import { makeMarkdownDoc } from "../../helpers/ydoc-factory.js";

describe("anchorsToStore", () => {
  const doc = makeMarkdownDoc("Hello there.\n\nThe quick brown fox.\n");
  const text = extractText(doc);
  const from = text.indexOf("quick");
  const unanchored = (textSnapshot?: string) =>
    annRecord({ range: { from, to: from + 5 }, ...(textSnapshot ? { textSnapshot } : {}) });

  it("places an unanchored record only where its own words confirm the offsets", () => {
    const places = (snapshot?: string) =>
      anchorsToStore(doc, text, [unanchored(snapshot)], "/a.md")?.places;
    expect(places("quick")).toEqual([["ann_1", from, from + 5]]);
    expect(places("brown")).toEqual([]);
    expect(places()).toEqual([]);
  });

  it("keeps nothing of an uploaded file or a scratchpad", () => {
    const records = [unanchored("quick")];
    expect(anchorsToStore(doc, text, records, "upload://1/a.md")).toBeUndefined();
    expect(anchorsToStore(doc, text, records, "upload://scratchpad/1/a.md")).toBeUndefined();
  });
});

describe("readPlaces", () => {
  it("drops each entry it cannot use", () => {
    const places = [
      ["a", 0, 2],
      ["b", 2, 1],
      ["c", 0, 9],
      ["d", -1, 2],
      ["e", 0.5, 2],
      1,
      [2, 0, 1],
    ];
    expect([...readPlaces({ text: "abcd", places })]).toEqual([["a", { from: 0, to: 2 }]]);
  });
});

describe("withoutAnchorText", () => {
  it.each([
    ["no text in it", '{"annotations":[]}'],
    ["cut off", '{"anchors":{"text":"x'],
    ["a comment that only quotes the key", '{"annotations":[{"content":"\\"anchors\\":"}]}'],
  ])("answers null: %s", (_name, raw) => {
    expect(withoutAnchorText(raw)).toBeNull();
  });
});
