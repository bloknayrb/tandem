import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkedBoxes,
  coverOf,
  DrawnCovers,
  overlapping,
  reaches,
} from "../../../src/client/editor/pmd-page-edit/drawn-covers";
import { type Underlay, UnderlayLayer } from "../../../src/client/editor/pmd-page-edit/underlay";
import type { DrawnBox } from "../../../src/client/utils/pmd-runs";

const PX = 96 / 72 / 1000;
const BOX: DrawnBox = [0, 72000, 540000, 100000, 130000, "eef5f2", 60000, 552000, 99500, 140000];

describe("drawn covers: the rules", () => {
  it("keeps only boxes that pass every check, joining a key's spans", () => {
    const got = checkedBoxes([
      ["0", [BOX, [0, 1, 2, 3]]],
      ["0", [[1, 72000, 540000, 100000, 130000, null, 0, 612000, 0, 792000]]],
      ["1", [[0, 72000, 540000, 100000, 130000, "EEF5F2", 0, 612000, 0, 792000]]], // not lower-case hex
      ["2", [[0, 72000, 540000, 100000, 130000, null, 80000, 612000, 0, 792000]]], // ground inside the box
      ["3", [[0, 72000, 540000, 100000, 130000, "url(x)", 0, 612000, 0, 792000]]],
      ["4", [[0, 72000, Number.NaN, 100000, 130000, null, 0, 612000, 0, 792000]]],
      [5, [BOX]],
    ]);
    expect([...got.keys()]).toEqual(["0"]);
    expect(got.get("0")?.map((b) => b[0])).toEqual([0, 1]);
    expect(checkedBoxes(null).size).toBe(0);
  });

  it("pads a cover by a pixel, but never past its ground", () => {
    const c = coverOf(BOX);
    expect(c.left).toBeCloseTo(72000 * PX - 1);
    // The ground's top is 0.5 pt above the box: less than the pixel.
    expect(c.top).toBeCloseTo(99500 * PX);
    expect(c.top + c.height).toBeCloseTo(130000 * PX + 1);
    expect(c.colour).toBe("eef5f2");
    expect(coverOf([0, 1000, 2000, 1000, 2000, null, 0, 9000, 0, 9000])).not.toHaveProperty(
      "colour",
    );
  });

  it("counts a text line only when it reaches well into the box", () => {
    const box = { left: 0, right: 100, top: 100, bottom: 140 };
    // A line above whose content area brushes the box by 2 px of its 20.
    expect(reaches({ left: 0, right: 80, top: 82, bottom: 102 }, box)).toBe(false);
    // A line moved down over it by 13 px.
    expect(reaches({ left: 0, right: 80, top: 93, bottom: 113 }, box)).toBe(true);
  });

  it("counts an overlap of more than a pixel both ways", () => {
    const a = { left: 0, right: 100, top: 0, bottom: 20 };
    expect(overlapping(a, { left: 50, right: 150, top: 18, bottom: 40 })).toBe(true);
    expect(overlapping(a, { left: 50, right: 150, top: 19.5, bottom: 40 })).toBe(false);
    expect(overlapping(a, { left: 99.5, right: 150, top: 0, bottom: 20 })).toBe(false);
  });
});

describe("drawn covers: a frame measured against old drawings", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("puts nothing on old drawings, and looks again against the new ones", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        text: {},
      },
    });
    let state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [schema.node("paragraph", null, [schema.text("ab")])]),
    });
    const parent = document.createElement("div");
    const dom = document.createElement("div");
    parent.append(dom);
    document.body.append(parent);
    let reads = 0;
    const view = {
      dom,
      get state() {
        reads++;
        return state;
      },
    } as unknown as EditorView;
    const images = {
      count: 1,
      image: () => null,
      window: () => ({ want: [], keepFrom: 0, keepTo: -1 }),
      listen: () => {},
      destroy: () => {},
    };
    const layer = new UnderlayLayer();
    layer.show(view, { width: 800, height: 1000, gap: 24, images } as unknown as Underlay);
    const covers = new DrawnCovers(view);
    covers.laid([["0", [BOX]]]);
    const tr = state.tr.insertText("x", 1);
    state = state.apply(tr);
    const before = frames.length; // the layer asks for frames of its own
    covers.edited([tr]);
    expect(frames).toHaveLength(before + 1);
    const ours = frames[before];
    // The next layout's drawings arrive before the frame runs.
    layer.show(view, {
      width: 800,
      height: 1000,
      gap: 24,
      images: { ...images },
    } as unknown as Underlay);
    reads = 0;
    const next = frames.length;
    ours(0);
    expect(reads).toBe(0);
    // It asks for another frame, which looks against the new drawings.
    expect(frames).toHaveLength(next + 1);
    frames[next](0);
    expect(reads).toBeGreaterThan(0);
    layer.remove();
  });

  it("takes a top-level key's inner boxes only when no shown leaf carries that key", () => {
    const view = { dom: document.createElement("div") } as unknown as EditorView;
    const covers = new DrawnCovers(view);
    covers.laid([
      ["3.0", [BOX]],
      ["3.1", [BOX]],
    ]);
    const of = (ids: (string | null)[], paths: (string | null)[]) =>
      (
        covers as unknown as { boxesOf: (i: string, a: typeof ids, b: typeof paths) => unknown[] }
      ).boxesOf("3", ids, paths);
    // Both leaves of block 3 collapsed and keyed "3": the boxes inside it.
    expect(of(["3", "3"], ["3", "3"])).toHaveLength(2);
    // One of them shown: none, or an editable item's box would be covered.
    expect(of(["3"], ["3", "3"])).toHaveLength(0);
  });

  it("maps its first change through a y-sync transaction by the leaves left alike", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        text: {},
      },
    });
    const para = (t: string) => schema.node("paragraph", null, [schema.text(t)]);
    let state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [para("aa"), para("bb"), para("cc")]),
    });
    const view = {
      dom: document.createElement("div"),
      get state() {
        return state;
      },
    } as unknown as EditorView;
    const covers = new DrawnCovers(view);
    covers.laid([["0", [BOX]]]);
    const local = state.tr.insertText("x", 6); // in "bb"
    state = state.apply(local);
    covers.edited([local]);
    const from = () => (covers as unknown as { from: number | null }).from;
    expect(from()).toBe(6);
    // Another window's edit in the last paragraph, replayed as one whole-document step.
    const after = schema.node("doc", null, [para("aa"), para("bxb"), para("ccz")]);
    const remote = state.tr
      .replaceWith(0, state.doc.content.size, after.content)
      .setMeta(ySyncPluginKey, {});
    state = state.apply(remote);
    covers.edited([remote]);
    expect(from()).toBe(6);
  });
});
